import { createHash, randomBytes } from "node:crypto";
import { LaneError } from "./errors.mjs";

/**
 * @typedef {import("./types.mjs").Io} Io
 */

/**
 * @typedef {object} WorktreeEntry
 * @property {string} path
 * @property {string | null} head
 * @property {string | null} branch
 * @property {boolean} detached
 * @property {boolean} bare
 * @property {boolean} locked
 * @property {boolean} prunable
 * @property {boolean} isMain
 */

const GIT_ENV = Object.freeze({ GIT_TERMINAL_PROMPT: "0" });

const PATH_INSPECT_SCRIPT =
  'const fs=require("node:fs");try{const s=fs.lstatSync(process.argv[1]);if(!s.isDirectory()){process.stdout.write("file");process.exit(0);}process.stdout.write(fs.readdirSync(process.argv[1]).length===0?"empty":"nonempty");}catch(e){if(e&&e.code==="ENOENT"){process.stdout.write("missing");process.exit(0);}process.stderr.write(String(e&&e.message||e));process.exit(1);}';

const REALPATH_MANY_SCRIPT =
  'const fs=require("node:fs");const paths=JSON.parse(process.argv[1]);process.stdout.write(JSON.stringify(paths.map((p)=>{if(typeof p!=="string"||!p)return null;try{return fs.realpathSync.native(p);}catch{return null;}})));';

const CLONE_PROBE_SCRIPT = [
  "(()=>{",
  'const fs=require("node:fs"),path=require("node:path"),{spawnSync}=require("node:child_process");',
  'const req=JSON.parse(Buffer.from(process.argv[1],"base64").toString("utf8"));',
  'const p=req.path,directUrl=req.directUrl||"",ghSlug=req.githubSlug||"";',
  'const write=(o)=>process.stdout.write(JSON.stringify(o));',
  'const clip=(s)=>String(s||"").slice(-16384);',
  'let state="missing";',
  "try{const s=fs.lstatSync(p);if(!s.isDirectory()){state=\"file\";}else{state=fs.readdirSync(p).length===0?\"empty\":\"nonempty\";}}catch(e){if(!e||e.code!==\"ENOENT\"){process.stderr.write(String(e&&e.message||e));process.exitCode=1;return;}}",
  'if(state==="file"){write({state});return;}',
  'const env=Object.assign({},process.env,{GIT_TERMINAL_PROMPT:"0"});',
  "const opts={encoding:\"utf8\",env,maxBuffer:64*1024*1024};",
  'if(state==="missing"||state==="empty"){',
  "  try{fs.mkdirSync(path.dirname(p),{recursive:true});}catch(e){write({state,mkdirError:String(e&&e.message||e)});return;}",
  "  let cloneUrl=directUrl,reportedProtocol=null,ghMissing=false;",
  "  if(ghSlug){",
  '    const g=spawnSync("gh",["config","get","git_protocol","-h","github.com"],opts);',
  '    if(g.error||g.status===127||g.status===9009){ghMissing=true;}',
  '    else if(g.status===0){const v=String(g.stdout||"").trim();if(v)reportedProtocol=v;}',
  '    cloneUrl=(reportedProtocol==="ssh")?("git@github.com:"+ghSlug+".git"):("https://github.com/"+ghSlug+".git");',
  "  }",
  "  if(cloneUrl){",
  '    const c=spawnSync("git",["clone",cloneUrl,p],opts);',
  '    if(c.error){write({state,cloned:false,cloneUrl,reportedProtocol,ghMissing,spawnError:c.error.message||String(c.error)});return;}',
  '    if(c.status===0){write({state,cloned:true,cloneUrl,reportedProtocol,ghMissing});return;}',
  '    write({state,cloned:false,cloneUrl,reportedProtocol,ghMissing,cloneCode:c.status,cloneStdout:clip(c.stdout),cloneStderr:clip(c.stderr)});return;',
  "  }",
  "  write({state});return;",
  "}",
  'const run=(a)=>spawnSync("git",["--no-optional-locks","-C",p,...a],opts);',
  'const gd=run(["rev-parse","--git-dir"]);',
  'if(gd.error){write({state,spawnError:gd.error.message||String(gd.error)});return;}',
  'if(gd.status!==0||!String(gd.stdout||"").trim()){write({state,isGit:false});return;}',
  'const pref=run(["rev-parse","--show-prefix"]);',
  'if(pref.error){write({state,spawnError:pref.error.message||String(pref.error)});return;}',
  'const bare=run(["rev-parse","--is-bare-repository"]);',
  'if(bare.error){write({state,spawnError:bare.error.message||String(bare.error)});return;}',
  'const isTopLevel=(pref.status===0&&String(pref.stdout||"").trim()==="")||(bare.status===0&&String(bare.stdout||"").trim()==="true");',
  'if(!isTopLevel){write({state,isGit:true,isTopLevel:false});return;}',
  'const orig=run(["config","--get","remote.origin.url"]);',
  'if(orig.error){write({state,spawnError:orig.error.message||String(orig.error)});return;}',
  'const originUrl=orig.status===0?(String(orig.stdout||"").trim()||null):null;',
  "write({state,isGit:true,isTopLevel:true,originUrl});",
  "})();",
].join("");

const WORKTREE_ADD_NO_TRACK_SCRIPT = [
  "(()=>{",
  'const {spawnSync}=require("node:child_process");',
  "const p=JSON.parse(process.argv[1]);",
  'const env=Object.assign({},process.env,{GIT_TERMINAL_PROMPT:"0"});',
  "const opts={encoding:\"utf8\",env,maxBuffer:64*1024*1024};",
  'const write=(o)=>process.stdout.write(JSON.stringify(o));',
  'const clip=(s)=>String(s||"").slice(-16384);',
  'const r=spawnSync("git",["-C",p.repo,...p.args],opts);',
  'if(r.error){write({spawnError:r.error.message||String(r.error)});return;}',
  'if(r.status!==0){write({code:r.status??1,stdout:clip(r.stdout),stderr:clip(r.stderr)});return;}',
  'const keys=["branch."+p.branch+".merge","branch."+p.branch+".remote"];',
  "let hasUpstream=false;",
  "for(const k of keys){",
  '  const c=spawnSync("git",["--no-optional-locks","-C",p.repo,"config","--local","--get",k],opts);',
  "  if(c.status===0){hasUpstream=true;break;}",
  "}",
  "if(hasUpstream){",
  '  spawnSync("git",["-C",p.repo,"branch","--unset-upstream",p.branch],opts);',
  "  for(const k of keys){",
  '    spawnSync("git",["-C",p.repo,"config","--local","--unset-all",k],opts);',
  "  }",
  "}",
  "write({code:0});",
  "})();",
].join("");

const IN_PROGRESS_OP_SCRIPT =
  'const fs=require("node:fs"),path=require("node:path");const d=process.argv[1];const checks=[["MERGE_HEAD","merge"],["rebase-merge","rebase"],["rebase-apply","rebase"],["CHERRY_PICK_HEAD","cherry-pick"],["REVERT_HEAD","revert"]];for(const[f,op]of checks){if(fs.existsSync(path.join(d,f))){process.stdout.write(op);process.exit(0);}}';

/**
 * Normalize a filesystem path reported by or passed to git:
 * convert backslashes to forward slashes and strip trailing slashes
 * while preserving `/` and Windows drive roots like `C:/`.
 *
 * @param {string} p
 * @returns {string}
 */
export function normalizeGitPath(p) {
  if (typeof p !== "string" || p.length === 0) return "";
  let s = p.replaceAll("\\", "/");
  while (s.length > 1 && s.endsWith("/")) {
    if (/^[A-Za-z]:\/$/.test(s)) break;
    s = s.slice(0, -1);
  }
  return s;
}

/**
 * @param {string} p
 * @returns {boolean}
 */
export function isAbsolutePathAnyOs(p) {
  return p.startsWith("/") || /^[A-Za-z]:\//.test(p);
}

/**
 * Resolve a possibly-relative git path against a base directory using forward slashes.
 *
 * @param {string} base
 * @param {string} rel
 * @returns {string}
 */
export function resolveGitRelative(base, rel) {
  const normRel = normalizeGitPath(rel);
  if (isAbsolutePathAnyOs(normRel)) return normRel;

  const normBase = normalizeGitPath(base);
  const driveMatch = /^([A-Za-z]:)(\/.*)?$/.exec(normBase);
  const uncShare = /^\/\/[^/]+\/[^/]+/.exec(normBase);
  let root = "";
  let rest = normBase;
  if (driveMatch) {
    root = `${driveMatch[1]}/`;
    rest = (driveMatch[2] ?? "").replace(/^\/+/, "");
  } else if (uncShare) {
    root = `${uncShare[0]}/`;
    rest = normBase.slice(uncShare[0].length);
  } else if (normBase.startsWith("/")) {
    root = "/";
    rest = normBase.replace(/^\/+/, "");
  }

  /** @type {string[]} */
  const parts = [];
  for (const seg of [...rest.split("/"), ...normRel.split("/")]) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (parts.length > 0 && parts[parts.length - 1] !== "..") {
        parts.pop();
      } else if (!root) {
        parts.push("..");
      }
    } else {
      parts.push(seg);
    }
  }
  return normalizeGitPath(`${root}${parts.join("/")}`);
}

/**
 * Never passes `opts.cwd` so missing directories return git exit code 128 on reachable hosts.
 *
 * @param {Io} io
 * @param {string | null} repo
 * @param {string[]} args
 * @param {{ readOnly?: boolean, timeoutMs?: number }} [opts]
 * @returns {Promise<{ code: number, stdout: string, stderr: string }>}
 */
function runGit(io, repo, args, opts = {}) {
  /** @type {string[]} */
  const argv = ["git"];
  if (opts.readOnly) {
    argv.push("--no-optional-locks");
  }
  if (repo !== null && repo !== undefined) {
    argv.push("-C", repo);
  }
  argv.push(...args);
  /** @type {{ env: Record<string, string>, timeoutMs?: number }} */
  const execOpts = { env: GIT_ENV };
  if (opts.timeoutMs !== undefined) {
    execOpts.timeoutMs = opts.timeoutMs;
  }
  return io.exec(argv, execOpts);
}

/**
 * @param {string} action
 * @param {{ code: number, stdout: string, stderr: string }} res
 * @returns {string}
 */
function gitDetail(action, res) {
  const text = res.stderr.trim() || res.stdout.trim();
  return text ? `${action}: ${text}` : `${action} failed (exit ${res.code})`;
}

export async function inspectPath(io, targetPath) {
  const inspect = await io.exec(["node", "-e", PATH_INSPECT_SCRIPT, "--", targetPath]);
  if (inspect.code !== 0) {
    throw new LaneError("error", gitDetail(`inspect '${targetPath}'`, inspect));
  }
  return /** @type {"missing" | "file" | "empty" | "nonempty"} */ (inspect.stdout.trim());
}

/**
 * Canonicalize a batch of paths on `io` using physical symlink resolution
 * (`fs.realpathSync.native`), falling back to `normalizeGitPath(p)` per entry
 * when a path does not exist or cannot be resolved.
 *
 * @param {Io} io
 * @param {string[]} targetPaths
 * @returns {Promise<string[]>}
 */
export async function realpathManyOnHost(io, targetPaths) {
  const fallback = targetPaths.map((p) => normalizeGitPath(p));
  if (targetPaths.length === 0) return [];
  try {
    const res = await io.exec(["node", "-e", REALPATH_MANY_SCRIPT, "--", JSON.stringify(targetPaths)]);
    if (res.code === 0 && res.stdout.length > 0) {
      const parsed = JSON.parse(res.stdout);
      if (Array.isArray(parsed) && parsed.length === targetPaths.length) {
        return parsed.map((val, i) =>
          typeof val === "string" && val.length > 0 ? normalizeGitPath(val) : fallback[i],
        );
      }
    }
  } catch {}
  return fallback;
}

/**
 * Probe the git directory for `worktree`. Returns `null` when git exits non-zero
 * (e.g. directory missing or not a git worktree), while propagating transport errors thrown by `io.exec`.
 *
 * @param {Io} io
 * @param {string} worktree
 * @returns {Promise<string | null>}
 */
export async function probeGitDir(io, worktree) {
  const res = await runGit(io, worktree, ["rev-parse", "--git-dir"], { readOnly: true });
  if (res.code !== 0) return null;
  const raw = res.stdout.trim();
  if (!raw) return null;
  return resolveGitRelative(worktree, raw);
}

/**
 * Resolve the worktree's own git admin directory.
 *
 * @param {Io} io
 * @param {string} worktree
 * @returns {Promise<string>}
 */
export async function gitDir(io, worktree) {
  const res = await runGit(io, worktree, ["rev-parse", "--git-dir"], { readOnly: true });
  if (res.code !== 0) {
    throw new LaneError("error", gitDetail(`git rev-parse --git-dir in '${worktree}'`, res));
  }
  const raw = res.stdout.trim();
  if (!raw) {
    throw new LaneError("error", `Could not resolve git directory for '${worktree}'`);
  }
  return resolveGitRelative(worktree, raw);
}

/**
 * Resolve the repository's shared common git directory.
 *
 * @param {Io} io
 * @param {string} repo
 * @returns {Promise<string>}
 */
export async function gitCommonDir(io, repo) {
  const res = await runGit(io, repo, ["rev-parse", "--git-common-dir"], { readOnly: true });
  if (res.code !== 0) {
    throw new LaneError("error", gitDetail(`git rev-parse --git-common-dir in '${repo}'`, res));
  }
  const raw = res.stdout.trim();
  if (!raw) {
    throw new LaneError("error", `Could not resolve git common directory for '${repo}'`);
  }
  return resolveGitRelative(repo, raw);
}

/**
 * Resolve the repository worktree root for `cwd` via git.
 *
 * @param {Io} io
 * @param {string} cwd
 * @returns {Promise<string>}
 */
export async function repoRoot(io, cwd) {
  const res = await runGit(io, cwd, ["rev-parse", "--show-toplevel"], { readOnly: true });
  if (res.code !== 0) {
    throw new LaneError("error", gitDetail(`git rev-parse --show-toplevel in '${cwd}'`, res));
  }
  const raw = res.stdout.trim();
  if (!raw) {
    throw new LaneError("error", `Could not determine repository root for '${cwd}'`);
  }
  return normalizeGitPath(raw);
}

/**
 * Resolve the main worktree root (or bare repository root) from porcelain worktree output.
 *
 * @param {Io} io
 * @param {string} cwd
 * @returns {Promise<string>}
 */
export async function mainWorktreeRoot(io, cwd) {
  const list = await worktreeList(io, cwd);
  if (list.length > 0) {
    return list[0].path;
  }
  return repoRoot(io, cwd);
}

/**
 * Return the currently checked-out branch in `worktree`, or `null` when HEAD is detached.
 *
 * @param {Io} io
 * @param {string} worktree
 * @returns {Promise<string | null>}
 */
export async function currentBranch(io, worktree) {
  const res = await runGit(io, worktree, ["branch", "--show-current"], { readOnly: true });
  if (res.code !== 0) {
    throw new LaneError("error", gitDetail(`git branch --show-current in '${worktree}'`, res));
  }
  const name = res.stdout.trim();
  return name.length > 0 ? name : null;
}

/**
 * Check whether any git ref resolves in `repo`.
 *
 * @param {Io} io
 * @param {string} repo
 * @param {string} ref
 * @returns {Promise<boolean>}
 */
export async function branchExists(io, repo, ref) {
  if (!ref) return false;
  const res = await runGit(io, repo, ["rev-parse", "--verify", "--quiet", ref], { readOnly: true });
  return res.code === 0;
}

/**
 * @param {Io} io
 * @param {string} repo
 * @param {string} branch
 * @returns {Promise<{state: "found", tip: string} | {state: "missing"} | {state: "unknown"}>}
 */
export async function hostBranchTip(io, repo, branch) {
  const ref = `refs/heads/${branch}`;
  const result = await runGit(io, repo, [
    "for-each-ref", "--format=%(refname)%09%(objectname)", ref,
  ], { readOnly: true, timeoutMs: 30_000 }).catch(() => null);
  if (result?.code !== 0) return { state: "unknown" };
  for (const line of result.stdout.split(/\r?\n/)) {
    const [name, tip] = line.split("\t");
    if (name === ref) return tip ? { state: "found", tip } : { state: "unknown" };
  }
  return { state: "missing" };
}

/**
 * @param {Io} io
 * @param {string} worktree
 * @returns {Promise<string | null>} HEAD's commit ID, or null if it could not be read.
 */
export async function hostWorktreeHead(io, worktree) {
  const result = await runGit(io, worktree, [
    "rev-parse", "--verify", "HEAD^{commit}",
  ], { readOnly: true, timeoutMs: 30_000 }).catch(() => null);
  return result?.code === 0 ? result.stdout.trim() || null : null;
}

/**
 * Check whether a local branch `refs/heads/<branch>` exists in `repo`.
 *
 * @param {Io} io
 * @param {string} repo
 * @param {string} branch
 * @returns {Promise<boolean>}
 */
export async function localBranchExists(io, repo, branch) {
  if (!branch) return false;
  const res = await runGit(
    io,
    repo,
    ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`],
    { readOnly: true },
  );
  return res.code === 0;
}

/**
 * Check whether `name` is a valid git branch name via `git check-ref-format --branch`.
 * Accepts either `(io, name)` or `(io, repo, name)`.
 *
 * @param {Io} io
 * @param {string} repoOrName
 * @param {string} [maybeName]
 * @returns {Promise<boolean>}
 */
export async function isValidBranchName(io, repoOrName, maybeName) {
  const hasRepo = typeof maybeName === "string";
  const repo = hasRepo ? repoOrName : null;
  const name = hasRepo ? maybeName : repoOrName;
  if (typeof name !== "string" || name.length === 0 || name.startsWith("-")) {
    return false;
  }
  const res = await runGit(io, repo, ["check-ref-format", "--branch", name], { readOnly: true });
  return res.code === 0;
}

/**
 * Determine the default branch of a repository:
 * checks `refs/remotes/origin/HEAD`, then `main`, then `master`.
 *
 * @param {Io} io
 * @param {string} repo
 * @returns {Promise<string>}
 */
export async function defaultBranch(io, repo) {
  const sym = await runGit(
    io,
    repo,
    ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"],
    { readOnly: true },
  );
  if (sym.code === 0) {
    const raw = sym.stdout.trim();
    const prefix = "refs/remotes/origin/";
    const branch = raw.startsWith(prefix) ? raw.slice(prefix.length) : raw;
    if (branch.length > 0) return branch;
  }

  if (await localBranchExists(io, repo, "main")) return "main";
  if (await localBranchExists(io, repo, "master")) return "master";
  if (await branchExists(io, repo, "refs/remotes/origin/main")) return "main";
  if (await branchExists(io, repo, "refs/remotes/origin/master")) return "master";

  const hasCommits = await branchExists(io, repo, "HEAD");
  if (!hasCommits) {
    throw new LaneError(
      "error",
      "The repository has no commits yet. Make an initial commit first, or set 'main_branch' in .lane.yaml.",
    );
  }
  throw new LaneError(
    "error",
    "Could not determine the default branch (e.g., 'main' or 'master'). Set 'main_branch' in .lane.yaml.",
  );
}

/**
 * Resolve the base ref for a new lane branch in order:
 * `prBase`, explicit `base`, configured `configBase`, then the current branch.
 * `"auto"` resolves to `mainBranch` if set, else `defaultBranch`.
 *
 * @param {Io} io
 * @param {string} repo
 * @param {{ prBase?: string | null, base?: string | null, configBase?: string | null, mainBranch?: string | null }} [opts]
 * @returns {Promise<string>}
 */
export async function resolveBase(io, repo, opts = {}) {
  const prBase = opts?.prBase?.trim() || null;
  if (prBase) return prBase;

  const explicitOrConfig = opts?.base?.trim() || opts?.configBase?.trim() || null;
  if (explicitOrConfig) {
    if (explicitOrConfig === "auto") {
      const main = opts?.mainBranch?.trim() || null;
      return main || defaultBranch(io, repo);
    }
    return explicitOrConfig;
  }

  const cur = await currentBranch(io, repo);
  if (cur) return cur;

  throw new LaneError(
    "error",
    "Cannot determine current branch (detached HEAD). Use --base to explicitly specify the starting point.",
  );
}

/**
 * List git worktrees for a repository from `git worktree list --porcelain -z`.
 *
 * @param {Io} io
 * @param {string} repo
 * @param {{ timeoutMs?: number }} [opts]
 * @returns {Promise<WorktreeEntry[]>}
 */
export async function worktreeList(io, repo, opts = {}) {
  const args = ["worktree", "list", "--porcelain"];
  const execOpts = { readOnly: true, timeoutMs: opts.timeoutMs };
  let res = await runGit(io, repo, [...args, "-z"], execOpts);
  const legacy = res.code === 129;
  if (legacy) res = await runGit(io, repo, args, execOpts);
  if (res.code !== 0) {
    throw new LaneError("error", gitDetail(`git worktree list in '${repo}'`, res));
  }

  /** @type {WorktreeEntry[]} */
  const entries = [];
  const lines = legacy ? res.stdout.split(/\r?\n/) : res.stdout.split("\0");
  /** @type {WorktreeEntry | null} */
  let current = null;

  const flush = () => {
    if (current) {
      entries.push(current);
      current = null;
    }
  };

  for (const line of lines) {
    if (line.length === 0) {
      flush();
      continue;
    }
    if (line.startsWith("worktree ")) {
      flush();
      current = {
        path: normalizeGitPath(line.slice("worktree ".length)),
        head: null,
        branch: null,
        detached: false,
        bare: false,
        locked: false,
        prunable: false,
        isMain: entries.length === 0,
      };
      continue;
    }
    if (!current) continue;
    if (line.startsWith("HEAD ")) {
      current.head = line.slice("HEAD ".length).trim();
    } else if (line.startsWith("branch ")) {
      const ref = line.slice("branch ".length).trim();
      current.branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
    } else if (line === "detached") {
      current.detached = true;
    } else if (line === "bare") {
      current.bare = true;
    } else if (line === "locked" || line.startsWith("locked ")) {
      current.locked = true;
    } else if (line === "prunable" || line.startsWith("prunable ")) {
      current.prunable = true;
    }
  }
  flush();

  return entries;
}

/**
 * Create a new git worktree. Unsets auto-configured upstream tracking when creating
 * a new branch unless `opts.trackUpstream` is true.
 *
 * @param {Io} io
 * @param {string} repo
 * @param {{ path: string, branch?: string | null, base?: string | null, createBranch?: boolean, trackUpstream?: boolean }} opts
 * @returns {Promise<void>}
 */
export async function worktreeAdd(io, repo, opts) {
  const { path: targetPath, branch, base, trackUpstream = false } = opts;
  if (!targetPath) {
    throw new LaneError("error", "worktreeAdd requires a target path");
  }

  let createBranch = opts.createBranch;
  if (createBranch === undefined) {
    if (branch) {
      createBranch = Boolean(base) || !(await localBranchExists(io, repo, branch));
    } else {
      createBranch = false;
    }
  }

  /** @type {string[]} */
  const args = ["worktree", "add"];
  if (createBranch) {
    if (!branch) {
      throw new LaneError("error", "worktreeAdd with createBranch requires a branch name");
    }
    if (!trackUpstream) {
      args.push("--no-track");
    }
    args.push("-b", branch, targetPath);
    if (base) {
      args.push(base);
    }
  } else {
    if (!branch && base) {
      args.push("--detach", targetPath, base);
    } else {
      args.push(targetPath);
      if (branch) {
        args.push(branch);
      }
    }
  }

  if (createBranch && !trackUpstream && branch) {
    const wrapped = await io.exec([
      "node",
      "-e",
      WORKTREE_ADD_NO_TRACK_SCRIPT,
      "--",
      JSON.stringify({ repo, args, branch }),
    ]);
    if (wrapped.code !== 0) {
      throw new LaneError("error", gitDetail(`git worktree add '${targetPath}'`, wrapped));
    }
    /** @type {{ code?: number, stdout?: string, stderr?: string, spawnError?: string }} */
    let out;
    try {
      out = JSON.parse(wrapped.stdout);
    } catch {
      throw new LaneError("error", `git worktree add '${targetPath}' returned invalid JSON`);
    }
    if (out.spawnError) {
      throw new LaneError("error", `failed to run "git": ${out.spawnError}`);
    }
    if (out.code !== 0) {
      throw new LaneError(
        "error",
        gitDetail(`git worktree add '${targetPath}'`, {
          code: out.code ?? 1,
          stdout: out.stdout ?? "",
          stderr: out.stderr ?? "",
        }),
      );
    }
    return;
  }

  const res = await runGit(io, repo, args);
  if (res.code !== 0) {
    throw new LaneError("error", gitDetail(`git worktree add '${targetPath}'`, res));
  }
}

/**
 * List local branches in a repository.
 *
 * @param {Io} io
 * @param {string} repo
 * @returns {Promise<string[]>}
 */
export async function branchList(io, repo) {
  const res = await runGit(
    io,
    repo,
    ["for-each-ref", "--format=%(refname:short)", "refs/heads"],
    { readOnly: true },
  );
  if (res.code !== 0) {
    throw new LaneError("error", gitDetail(`git for-each-ref in '${repo}'`, res));
  }
  return res.stdout
    .replaceAll("\r\n", "\n")
    .split("\n")
    .filter((line) => line.length > 0);
}

/**
 * Remove a git worktree without `--force` unless `opts.force` is true.
 *
 * @param {Io} io
 * @param {string} repo
 * @param {{ path: string, force: boolean }} opts
 * @returns {Promise<void>}
 */
export async function worktreeRemove(io, repo, opts) {
  /** @type {string[]} */
  const args = ["worktree", "remove"];
  if (opts.force === true) {
    args.push("--force");
  }
  args.push(opts.path);
  const res = await runGit(io, repo, args);
  if (res.code !== 0) {
    throw new LaneError("error", gitDetail(`git worktree remove '${opts.path}'`, res));
  }
}

/**
 * Move a registered git worktree to a new path.
 *
 * @param {Io} io
 * @param {string} repo
 * @param {string} from
 * @param {string} to
 * @returns {Promise<void>}
 */
export async function worktreeMove(io, repo, from, to) {
  const res = await runGit(io, repo, ["worktree", "move", from, to]);
  if (res.code !== 0) {
    throw new LaneError("error", gitDetail(`git worktree move '${from}' to '${to}'`, res));
  }
}

/**
 * Prune stale worktree administrative entries.
 *
 * @param {Io} io
 * @param {string} repo
 * @returns {Promise<void>}
 */
export async function pruneWorktrees(io, repo) {
  const res = await runGit(io, repo, ["worktree", "prune"]);
  if (res.code !== 0) {
    throw new LaneError("error", gitDetail(`git worktree prune in '${repo}'`, res));
  }
}

/**
 * Delete a local git branch (`-d`, or `-D` when `opts.force` is true).
 *
 * @param {Io} io
 * @param {string} repo
 * @param {{ branch: string, force: boolean }} opts
 * @returns {Promise<void>}
 */
export async function branchDelete(io, repo, opts) {
  const flag = opts.force === true ? "-D" : "-d";
  const res = await runGit(io, repo, ["branch", flag, opts.branch]);
  if (res.code !== 0) {
    throw new LaneError("error", gitDetail(`git branch ${flag} '${opts.branch}'`, res));
  }
}

/**
 * Check for worktree checkouts before deleting a branch at its expected commit.
 *
 * @param {Io} io
 * @param {string} repo
 * @param {string} branch
 * @param {string} tip
 * @returns {Promise<void>}
 */
export async function branchDeleteAtTip(io, repo, branch, tip) {
  const checkout = (await worktreeList(io, repo, { timeoutMs: 30_000 })).find((wt) => wt.branch === branch);
  if (checkout) {
    throw new LaneError("error", `Cannot delete branch '${branch}' used by worktree at '${checkout.path}'`);
  }
  const ref = `refs/heads/${branch}`;
  const res = await runGit(io, repo, ["update-ref", "-d", ref, tip]);
  if (res.code !== 0) {
    throw new LaneError("error", gitDetail(`git update-ref -d '${ref}'`, res));
  }
  await runGit(io, repo, ["config", "--local", "--remove-section", `branch.${branch}`]).catch(() => {});
}

/**
 * Rename a local git branch.
 *
 * @param {Io} io
 * @param {string} repo
 * @param {string} oldName
 * @param {string} newName
 * @returns {Promise<void>}
 */
export async function branchRename(io, repo, oldName, newName) {
  const res = await runGit(io, repo, ["branch", "-m", oldName, newName]);
  if (res.code !== 0) {
    throw new LaneError("error", gitDetail(`git branch -m '${oldName}' '${newName}'`, res));
  }
}

/**
 * Check whether `opts.branch` is merged into `opts.into` (resolving local ref first, else `origin/<into>`).
 *
 * @param {Io} io
 * @param {string} repo
 * @param {{ branch: string, into: string }} opts
 * @returns {Promise<boolean>}
 */
export async function isMerged(io, repo, opts) {
  const { branch, into } = opts;
  const branchRef = (await localBranchExists(io, repo, branch))
    ? `refs/heads/${branch}`
    : branch;

  let targetRef = null;
  if (await branchExists(io, repo, `refs/heads/${into}`)) {
    targetRef = `refs/heads/${into}`;
  } else if (await branchExists(io, repo, into)) {
    targetRef = into;
  } else if (await branchExists(io, repo, `refs/remotes/origin/${into}`)) {
    targetRef = `refs/remotes/origin/${into}`;
  } else {
    throw new LaneError("error", `Target ref '${into}' does not exist`);
  }

  const res = await runGit(
    io,
    repo,
    ["merge-base", "--is-ancestor", branchRef, targetRef],
    { readOnly: true },
  );
  if (res.code === 0) return true;
  if (res.code === 1) return false;
  throw new LaneError("error", gitDetail(`git merge-base --is-ancestor '${branchRef}' '${targetRef}'`, res));
}

/**
 * Inspect staged, unstaged, and untracked files in a worktree.
 * Uses NUL-delimited porcelain output and skips rename/copy source entries.
 *
 * @param {Io} io
 * @param {string} worktree
 * @returns {Promise<{ staged: string[], unstaged: string[], untracked: string[] }>}
 */
export async function isClean(io, worktree) {
  const res = await runGit(
    io,
    worktree,
    ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
    { readOnly: true },
  );
  if (res.code !== 0) {
    throw new LaneError("error", gitDetail(`git status in '${worktree}'`, res));
  }

  /** @type {string[]} */
  const staged = [];
  /** @type {string[]} */
  const unstaged = [];
  /** @type {string[]} */
  const untracked = [];

  const records = res.stdout.split("\0");
  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    if (rec.length < 4) continue;
    const x = rec[0];
    const y = rec[1];
    const filePath = rec.slice(3);

    if (x === "?" && y === "?") {
      untracked.push(filePath);
    } else if (x === "!" && y === "!") {
      continue;
    } else {
      if (x !== " ") staged.push(filePath);
      if (y !== " ") unstaged.push(filePath);
      if (x === "R" || x === "C" || y === "R" || y === "C") {
        i++;
      }
    }
  }

  return { staged, unstaged, untracked };
}

/**
 * Read a remote's configured URL, or `null` if the remote is not configured.
 *
 * @param {Io} io
 * @param {string} repo
 * @param {string} [remote]
 * @returns {Promise<string | null>}
 */
export async function remoteUrl(io, repo, remote = "origin") {
  const res = await runGit(
    io,
    repo,
    ["config", "--get", `remote.${remote}.url`],
    { readOnly: true },
  );
  if (res.code === 0) {
    const url = res.stdout.trim();
    return url.length > 0 ? url : null;
  }
  if (res.code === 1) return null;
  throw new LaneError("error", gitDetail(`git config --get remote.${remote}.url`, res));
}

/**
 * List configured git remotes.
 *
 * @param {Io} io
 * @param {string} repo
 * @returns {Promise<string[]>}
 */
export async function listRemotes(io, repo) {
  const res = await runGit(io, repo, ["remote"], { readOnly: true });
  if (res.code !== 0) {
    throw new LaneError("error", gitDetail(`git remote in '${repo}'`, res));
  }
  return res.stdout
    .replaceAll("\r\n", "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/**
 * Fetch from a remote, with optional `--prune`, explicit `refspec`, and `timeoutMs`.
 *
 * @param {Io} io
 * @param {string} repo
 * @param {string} [remote]
 * @param {{ prune?: boolean, refspec?: string, timeoutMs?: number }} [opts]
 * @returns {Promise<void>}
 */
export async function fetchRemote(io, repo, remote = "origin", opts = {}) {
  /** @type {string[]} */
  const args = ["fetch"];
  if (opts?.prune) args.push("--prune");
  args.push(remote);
  if (opts?.refspec) args.push(opts.refspec);
  const res = await runGit(
    io,
    repo,
    args,
    opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {},
  );
  if (res.code !== 0) {
    throw new LaneError("error", gitDetail(`git fetch ${remote}`, res));
  }
}

/**
 * A host clone's local branches and cached tracking refs can both be stale.
 * Only ancestry against a branch fetched during this check counts.
 *
 * @param {Io} io
 * @param {string} repo
 * @param {{ tip: string, base?: string | null, mainBranch?: string | null }} opts
 */
export async function isHostLaneMerged(io, repo, { tip, base, mainBranch }) {
  const timeoutMs = 30_000;
  if (!(await remoteUrl(io, repo).catch(() => null))) return false;

  let defaultName = mainBranch?.trim();
  let recorded = base;
  if (recorded && (
    ["origin", "HEAD", "origin/HEAD", "@"].includes(recorded) ||
    recorded.startsWith("refs/") ||
    /[~^:]|@\{|\.\./.test(recorded) ||
    /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(recorded)
  )) {
    recorded = null;
  }

  // origin/topic can name a literal branch on origin, even when the clone has never fetched it.
  const literalRef = recorded?.startsWith("origin/") ? `refs/heads/${recorded}` : null;
  if (!defaultName || literalRef) {
    const query = ["ls-remote", "--symref", "origin", "HEAD"];
    if (literalRef) query.push(literalRef);
    const refs = await runGit(io, repo, query, { readOnly: true, timeoutMs }).catch(() => null);
    const advertisement = refs?.code === 0 ? refs.stdout : "";
    defaultName ||= /^ref: refs\/heads\/([^\t\r\n]+)\tHEAD\r?$/m.exec(advertisement)?.[1];
    if (recorded && literalRef) {
      const literalExists = advertisement.split(/\r?\n/).some(line => line.split("\t")[1] === literalRef);
      if (!literalExists) recorded = refs?.code === 0 ? recorded.slice("origin/".length) : null;
    }
  }

  let merged = false;
  for (const name of new Set([defaultName, recorded])) {
    if (!name || !(await isValidBranchName(io, repo, name).catch(() => false))) continue;
    const tracking = `refs/remotes/origin/${name}`;
    try {
      await fetchRemote(io, repo, "origin", { refspec: `+refs/heads/${name}:${tracking}`, timeoutMs });
      const result = await runGit(io, repo, ["merge-base", "--is-ancestor", tip, tracking], { readOnly: true });
      if (result.code === 0) merged = true;
    } catch {
      // A failed fetch or host command supplies no evidence for this candidate.
    }
  }
  return merged;
}

/**
 * List local branches whose upstream tracking branch is gone (`[gone]`).
 *
 * @param {Io} io
 * @param {string} repo
 * @returns {Promise<string[]>}
 */
export async function goneBranches(io, repo) {
  const res = await runGit(
    io,
    repo,
    ["for-each-ref", "--format=%(refname:short)\t%(upstream:track)", "refs/heads"],
    { readOnly: true },
  );
  if (res.code !== 0) {
    throw new LaneError("error", gitDetail(`git for-each-ref in '${repo}'`, res));
  }
  /** @type {string[]} */
  const gone = [];
  for (const line of res.stdout.replaceAll("\r\n", "\n").split("\n")) {
    if (!line) continue;
    const tab = line.indexOf("\t");
    if (tab === -1) continue;
    const branch = line.slice(0, tab);
    const track = line.slice(tab + 1).trim();
    if (track === "[gone]") {
      gone.push(branch);
    }
  }
  return gone;
}

/**
 * Check whether `filePath` is ignored by git in `repo`.
 *
 * @param {Io} io
 * @param {string} repo
 * @param {string} filePath
 * @returns {Promise<boolean>}
 */
export async function isPathIgnored(io, repo, filePath) {
  const res = await runGit(io, repo, ["check-ignore", "-q", "--", filePath], { readOnly: true });
  if (res.code === 0) return true;
  if (res.code === 1) return false;
  throw new LaneError("error", gitDetail(`git check-ignore '${filePath}'`, res));
}

/**
 * Parse a fork branch specification `owner:branch` while rejecting URLs and `git@`.
 *
 * @param {string} spec
 * @returns {{ owner: string, branch: string } | null}
 */
export function parseForkBranchSpec(spec) {
  if (typeof spec !== "string" || spec.length === 0) return null;
  if (spec.includes("://") || spec.startsWith("git@")) return null;
  const idx = spec.indexOf(":");
  if (idx <= 0 || idx === spec.length - 1) return null;
  const owner = spec.slice(0, idx);
  const branch = spec.slice(idx + 1);
  if (owner.includes("/") || owner.includes("\\") || /\s/.test(owner) || /\s/.test(branch)) {
    return null;
  }
  return { owner, branch };
}

/**
 * Parse a remote branch specification `<remote>/<branch>` by splitting on the first `/`.
 *
 * @param {string} spec
 * @returns {{ remote: string, branch: string } | null}
 */
export function parseRemoteBranchSpec(spec) {
  if (typeof spec !== "string" || spec.length === 0) return null;
  if (spec.includes("://") || spec.startsWith("/")) return null;
  const idx = spec.indexOf("/");
  if (idx <= 0 || idx === spec.length - 1) return null;
  return {
    remote: spec.slice(0, idx),
    branch: spec.slice(idx + 1),
  };
}

/**
 * Parse `{ owner, name }` from a remote git URL (`https://`, `http://`, `ssh://`, `git://`, or SCP `git@host:owner/name`).
 * Returns `null` for local paths or `file://` URLs.
 *
 * @param {string} url
 * @returns {{ owner: string, name: string } | null}
 */
export function parseRemoteProject(url) {
  if (typeof url !== "string") return null;
  const trimmed = url.trim();
  if (!trimmed || trimmed.startsWith("file://")) return null;

  let repoPath = null;
  if (/^(?:https?|ssh|git|git\+ssh|ssh\+git):\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      repoPath = parsed.pathname;
    } catch {
      return null;
    }
  } else {
    if (/^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.startsWith("/") || trimmed.startsWith("./") || trimmed.startsWith("../")) {
      return null;
    }
    const scp = /^(?:[^@/\s]+@)?([A-Za-z0-9._-]+):(.+)$/.exec(trimmed);
    if (!scp) return null;
    const host = scp[1];
    if (host.length === 1 && !trimmed.includes("@")) return null;
    repoPath = scp[2];
  }

  let cleaned = repoPath.replaceAll("\\", "/").replace(/^\/+/, "").replace(/\/+$/, "");
  if (cleaned.endsWith(".git")) {
    cleaned = cleaned.slice(0, -4);
  }
  const segments = cleaned.split("/").filter((s) => s.length > 0);
  if (segments.length < 2) return null;
  const name = segments[segments.length - 1];
  const owner = segments.slice(0, -1).join("/");
  return { owner, name };
}

/**
 * @param {string} originUrl
 * @param {string} owner
 * @param {string} repoName
 * @returns {string}
 */
function buildForkUrl(originUrl, owner, repoName) {
  const trimmed = originUrl.trim();
  const suffix = trimmed.endsWith(".git") ? ".git" : "";
  if (/^(?:https?|ssh|git):\/\//i.test(trimmed)) {
    const parsed = new URL(trimmed);
    parsed.pathname = `/${owner}/${repoName}${suffix}`;
    return parsed.toString();
  }
  const scp = /^((?:[^@/\s]+@)?[A-Za-z0-9._-]+):/.exec(trimmed);
  if (scp) {
    return `${scp[1]}:${owner}/${repoName}${suffix}`;
  }
  return `https://github.com/${owner}/${repoName}.git`;
}

/**
 * Resolve the remote name for a fork `owner` without mutating git config:
 * returns `"origin"`, an existing remote matching `owner`, or `"fork-<owner>"`.
 *
 * @param {Io} io
 * @param {string} repo
 * @param {string} owner
 * @returns {Promise<string>}
 */
export async function resolveForkRemoteName(io, repo, owner) {
  const needle = owner.toLowerCase();
  const origin = await remoteUrl(io, repo, "origin");
  if (origin) {
    const parsed = parseRemoteProject(origin);
    if (parsed && parsed.owner.toLowerCase() === needle) {
      return "origin";
    }
  }

  const remotes = await listRemotes(io, repo);
  for (const name of remotes) {
    if (name === "origin") continue;
    const u = await remoteUrl(io, repo, name);
    if (!u) continue;
    const parsed = parseRemoteProject(u);
    if (parsed && parsed.owner.toLowerCase() === needle) {
      return name;
    }
  }

  return `fork-${owner}`;
}

/**
 * Ensure a remote for `owner` exists matching the `origin` URL scheme, adding or updating `fork-<owner>`.
 *
 * @param {Io} io
 * @param {string} repo
 * @param {string} owner
 * @returns {Promise<string>}
 */
export async function ensureForkRemote(io, repo, owner) {
  const origin = await remoteUrl(io, repo, "origin");
  if (!origin) {
    throw new LaneError("error", "Cannot configure fork remote without an 'origin' remote");
  }
  const originProj = parseRemoteProject(origin);
  if (!originProj) {
    throw new LaneError("error", `Cannot parse repository from origin URL '${origin}'`);
  }

  const resolved = await resolveForkRemoteName(io, repo, owner);
  if (resolved === "origin") return "origin";

  const remotes = await listRemotes(io, repo);
  if (remotes.includes(resolved) && resolved !== `fork-${owner}`) {
    return resolved;
  }

  const forkUrl = buildForkUrl(origin, owner, originProj.name);
  const remoteName = `fork-${owner}`;
  const args = remotes.includes(remoteName)
    ? ["remote", "set-url", remoteName, forkUrl]
    : ["remote", "add", remoteName, forkUrl];
  const res = await runGit(io, repo, args);
  if (res.code !== 0) {
    throw new LaneError("error", gitDetail(`git ${args.join(" ")}`, res));
  }
  return remoteName;
}

/**
 * @param {Io} io
 * @param {string} repo
 * @param {string} localSha
 * @param {string} remoteSha
 * @param {string} remoteFullRef
 * @param {string} [tagSuffix]
 * @returns {Promise<boolean>}
 */
async function matchesOriginRef(io, repo, localSha, remoteSha, remoteFullRef, tagSuffix = "") {
  /** @param {string} target */
  async function check(target) {
    if (tagSuffix) {
      const rev = await runGit(io, repo, [
        "rev-parse", "--verify", "--quiet", `${target}${tagSuffix}^{commit}`,
      ], { readOnly: true });
      return rev.code === 0 ? rev.stdout.trim() === localSha : null;
    }
    if (target === localSha) return true;
    const anc = await runGit(io, repo, ["merge-base", "--is-ancestor", localSha, target], { readOnly: true });
    if (anc.code === 1) return false;
    return anc.code === 0 ? true : null;
  }
  const matches = await check(remoteSha);
  if (matches !== null) return matches;

  const tmpRef = `refs/lane-tmp/ensure-${process.pid}-${randomBytes(6).toString("hex")}`;
  try {
    const fetched = await runGit(io, repo, [
      "fetch",
      "--no-tags",
      "--quiet",
      "origin",
      `+${remoteFullRef}:${tmpRef}`,
    ]);
    if (fetched.code !== 0) return false;
    return (await check(tmpRef)) === true;
  } finally {
    await runGit(io, repo, ["update-ref", "-d", tmpRef]).catch(() => {});
  }
}

/**
 * Verify that `ref` is pushed to `origin` with no unpushed local commits ahead of `origin`.
 * Throws a `LaneError` naming `ref` to push otherwise.
 *
 * @param {Io} io
 * @param {string} repo
 * @param {string} ref
 * @returns {Promise<void>}
 */
export async function ensurePushed(io, repo, ref) {
  const origin = await remoteUrl(io, repo, "origin");
  if (!origin) {
    throw new LaneError(
      "error",
      `Cannot verify '${ref}' on origin: remote 'origin' is not configured`,
    );
  }

  const baseName = ref.split(/[~^]|@\{(?!(?:u|upstream|push|-\d+)\})/i, 1)[0];
  const symbolic = await runGit(io, repo, [
    "rev-parse", "--symbolic-full-name", "--verify", "--quiet", "--end-of-options", baseName,
  ], { readOnly: true });
  let fullName = baseName === "HEAD" || baseName === "@" ? baseName : symbolic.stdout.trim();
  if (!fullName && baseName && !baseName.startsWith("refs/")) {
    const candidates = ref.startsWith("@{", baseName.length)
      ? [`refs/${baseName}`, `refs/heads/${baseName}`, `refs/remotes/${baseName}`, `refs/remotes/${baseName}/HEAD`]
      : [`refs/tags/${baseName}`];
    for (const candidate of candidates) {
      const exists = await runGit(io, repo, ["show-ref", "--verify", "--quiet", candidate], { readOnly: true });
      if (exists.code === 0) {
        fullName = candidate;
        break;
      }
    }
  }
  fullName ||= baseName;
  if (fullName.startsWith("refs/remotes/") && !fullName.startsWith("refs/remotes/origin/")) {
    throw new LaneError("error", `Ref '${ref}' tracks another remote and cannot be resolved on origin`);
  }

  /** @type {string[]} */
  let lsQueries;
  /** @type {"head" | "tag" | "any"} */
  let queryKind = "any";
  /** @type {string} */
  let remoteName = baseName;

  if (fullName.startsWith("refs/tags/")) {
    remoteName = fullName.slice("refs/tags/".length);
    queryKind = "tag";
    lsQueries = [`refs/tags/${remoteName}`, `refs/tags/${remoteName}^{}`];
  } else if (fullName.startsWith("refs/remotes/origin/")) {
    remoteName = fullName.slice("refs/remotes/origin/".length);
    queryKind = "head";
    lsQueries = [`refs/heads/${remoteName}`];
  } else if (fullName.startsWith("origin/")) {
    remoteName = fullName.slice("origin/".length);
    queryKind = "head";
    lsQueries = [`refs/heads/${remoteName}`];
  } else if (fullName.startsWith("refs/heads/")) {
    remoteName = fullName.slice("refs/heads/".length);
    queryKind = "head";
    lsQueries = [`refs/heads/${remoteName}`];
  } else {
    lsQueries = [`refs/heads/${remoteName}`, `refs/tags/${remoteName}`, `refs/tags/${remoteName}^{}`];
  }

  const ls = await runGit(io, repo, ["ls-remote", "origin", ...lsQueries], { readOnly: true });
  if (ls.code !== 0) {
    throw new LaneError("error", gitDetail(`git ls-remote origin '${ref}'`, ls));
  }

  /** @type {string | null} */
  let remoteSha = null;
  /** @type {string | null} */
  let matchedRef = null;
  /** @type {string | null} */
  let tagSha = null;
  /** @type {string | null} */
  let peeledTagSha = null;

  for (const line of ls.stdout.replaceAll("\r\n", "\n").split("\n")) {
    if (!line.trim()) continue;
    const [sha, fullRef] = line.split("\t");
    if (!sha || !fullRef) continue;
    if (queryKind !== "tag" && fullRef === `refs/heads/${remoteName}`) {
      remoteSha = sha.trim();
      matchedRef = fullRef;
      break;
    }
    if (queryKind !== "head" && fullRef === `refs/tags/${remoteName}^{}`) {
      peeledTagSha = sha.trim();
    } else if (queryKind !== "head" && fullRef === `refs/tags/${remoteName}`) {
      tagSha = sha.trim();
    }
  }
  if (!remoteSha && (peeledTagSha || tagSha)) {
    remoteSha = peeledTagSha ?? tagSha;
    matchedRef = `refs/tags/${remoteName}`;
  }

  const localRes = await runGit(
    io,
    repo,
    ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`],
    { readOnly: true },
  );
  const localSha = localRes.code === 0 ? localRes.stdout.trim() : null;

  if (!localSha && baseName !== ref) {
    throw new LaneError("error", `Cannot resolve '${ref}' to a commit`);
  }
  if (remoteSha && matchedRef) {
    if (!localSha) return;
    if (tagSha && baseName !== ref) {
      if (await matchesOriginRef(io, repo, localSha, tagSha, matchedRef, ref.slice(baseName.length))) return;
      throw new LaneError("error", `Ref '${ref}' resolves differently on origin; push '${baseName}' first`);
    }
    if (await matchesOriginRef(io, repo, localSha, remoteSha, matchedRef)) return;
    throw new LaneError(
      "error",
      `Ref '${ref}' has local commits not pushed to origin; push '${ref}' first`,
    );
  }

  if (queryKind === "any" && localSha) {
    const isLocalNamedRef = fullName.startsWith("refs/") || (await localBranchExists(io, repo, baseName));
    if (!isLocalNamedRef) {
      const containing = await runGit(
        io,
        repo,
        ["for-each-ref", "--format=%(refname)", `--contains=${localSha}`, "refs/remotes/origin"],
        { readOnly: true },
      );
      if (containing.code === 0) {
        const originRefs = containing.stdout
          .replaceAll("\r\n", "\n")
          .split("\n")
          .map((s) => s.trim())
          .filter((s) => s.startsWith("refs/remotes/origin/") && s !== "refs/remotes/origin/HEAD");
        for (const trackingRef of originRefs) {
          const branchNameOnOrigin = trackingRef.slice("refs/remotes/origin/".length);
          const checkLs = await runGit(
            io,
            repo,
            ["ls-remote", "--heads", "origin", `refs/heads/${branchNameOnOrigin}`],
            { readOnly: true },
          );
          if (checkLs.code !== 0) continue;
          const firstLine = checkLs.stdout.replaceAll("\r\n", "\n").split("\n").find((l) => l.trim().length > 0);
          if (!firstLine) continue;
          const [headSha, fullRef] = firstLine.split("\t");
          if (
            headSha &&
            fullRef === `refs/heads/${branchNameOnOrigin}` &&
            (await matchesOriginRef(io, repo, localSha, headSha.trim(), fullRef))
          ) {
            return;
          }
        }
      }
      throw new LaneError(
        "error",
        `Commit '${ref}' is not pushed to origin; push a branch containing '${ref}' first`,
      );
    }
  }

  throw new LaneError("error", `Ref '${ref}' is not pushed to origin; push '${ref}' first`);
}

/**
 * @param {string} raw
 * @returns {string}
 */
function normalizeUrlKey(raw) {
  let s = normalizeGitPath(raw.trim());
  if (s.endsWith(".git")) s = s.slice(0, -4);
  return s;
}

const GITHUB_HOSTS = new Set(["github.com", "www.github.com", "ssh.github.com"]);

/**
 * @param {string} url
 * @returns {{ owner: string, name: string } | null}
 */
function parseGitHubProject(url) {
  if (typeof url !== "string") return null;
  const trimmed = url.trim();
  if (!trimmed || trimmed.startsWith("file://")) return null;

  let repoPath = null;
  if (/^(?:https?|ssh|git|git\+ssh|ssh\+git):\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (!GITHUB_HOSTS.has(parsed.hostname.toLowerCase().replace(/\.$/, ""))) return null;
      repoPath = parsed.pathname;
    } catch {
      return null;
    }
  } else {
    if (
      /^[A-Za-z]:[\\/]/.test(trimmed) ||
      trimmed.startsWith("/") ||
      trimmed.startsWith("./") ||
      trimmed.startsWith("../")
    ) {
      return null;
    }
    const scp = /^(?:[^@/\s]+@)?([A-Za-z0-9._-]+):(.+)$/.exec(trimmed);
    if (!scp) return null;
    if (!GITHUB_HOSTS.has(scp[1].toLowerCase().replace(/\.$/, ""))) return null;
    repoPath = scp[2];
  }

  let cleaned = repoPath.replaceAll("\\", "/").replace(/^\/+/, "").replace(/\/+$/, "");
  if (cleaned.endsWith(".git")) {
    cleaned = cleaned.slice(0, -4);
  }
  const segments = cleaned.split("/").filter((s) => s.length > 0);
  if (segments.length !== 2) return null;
  const [owner, name] = segments;
  if (
    owner === "." ||
    owner === ".." ||
    name === "." ||
    name === ".." ||
    /\s/.test(owner) ||
    /\s/.test(name)
  ) {
    return null;
  }
  return { owner, name };
}

/**
 * Clone `opts.project` into `opts.path` if missing. Idempotent when `opts.path`
 * already holds the same repository; refuses another repository or non-empty non-repo directory.
 *
 * @param {Io} io
 * @param {{ path: string, project: string, url?: string }} opts
 * @returns {Promise<void>}
 */
export async function cloneIfMissing(io, opts) {
  const { path: targetPath, project, url } = opts;
  const githubTarget = url
    ? parseGitHubProject(url)
    : /^[^/\s]+\/[^/\s]+$/.test(project) && !project.includes("..")
      ? { owner: project.split("/")[0], name: project.split("/")[1] }
      : null;
  const githubSlug = githubTarget ? `${githubTarget.owner}/${githubTarget.name}` : "";
  const directCloneUrl = githubSlug ? "" : url || "";
  const probePayload = Buffer.from(
    JSON.stringify({
      path: targetPath,
      directUrl: directCloneUrl,
      githubSlug,
    }),
    "utf8",
  ).toString("base64");
  const probeRes = await io.exec(["node", "-e", CLONE_PROBE_SCRIPT, "--", probePayload]);
  if (probeRes.code !== 0) {
    throw new LaneError("error", gitDetail(`inspect '${targetPath}'`, probeRes));
  }
  /** @type {{ state: string, isGit?: boolean, isTopLevel?: boolean, originUrl?: string | null, mkdirError?: string, spawnError?: string, cloned?: boolean, cloneUrl?: string, reportedProtocol?: string | null, ghMissing?: boolean, cloneCode?: number, cloneStdout?: string, cloneStderr?: string }} */
  let probe;
  try {
    probe = JSON.parse(probeRes.stdout);
  } catch {
    throw new LaneError("error", `inspect '${targetPath}' returned invalid JSON`);
  }

  const protocolNote = githubSlug
    ? ` (host git_protocol: ${probe.reportedProtocol ?? (probe.ghMissing ? "unavailable (gh not found)" : "unset")})`
    : "";

  if (probe.spawnError) {
    const cloneContext = probe.cloneUrl
      ? ` (git clone '${probe.cloneUrl}' into '${targetPath}'${protocolNote})`
      : "";
    throw new LaneError("error", `failed to run "git": ${probe.spawnError}${cloneContext}`);
  }

  if (probe.state === "file") {
    throw new LaneError("error", `Clone path '${targetPath}' exists and is not a directory`);
  }

  if (probe.state === "nonempty") {
    if (!probe.isGit) {
      throw new LaneError(
        "error",
        `Directory '${targetPath}' already exists and is not a git repository`,
      );
    }

    if (!probe.isTopLevel) {
      throw new LaneError(
        "error",
        `Directory '${targetPath}' is inside another git repository, not a clone of '${project}'`,
      );
    }

    const actualOrigin = probe.originUrl ?? null;
    const parsedActual = actualOrigin ? parseRemoteProject(actualOrigin) : null;
    const parsedExpectedUrl = url ? parseRemoteProject(url) : null;

    let matches = false;
    if (url && actualOrigin) {
      if (normalizeUrlKey(actualOrigin) === normalizeUrlKey(url)) {
        matches = true;
      } else if (
        parsedActual &&
        parsedExpectedUrl &&
        `${parsedActual.owner}/${parsedActual.name}`.toLowerCase() ===
          `${parsedExpectedUrl.owner}/${parsedExpectedUrl.name}`.toLowerCase()
      ) {
        matches = true;
      }
    } else if (parsedActual) {
      matches = `${parsedActual.owner}/${parsedActual.name}`.toLowerCase() === project.toLowerCase();
    }

    if (!matches) {
      throw new LaneError(
        "error",
        `Directory '${targetPath}' holds a different repository (${actualOrigin ?? "no origin"}), expected '${project}'`,
      );
    }
    return;
  }

  if (probe.mkdirError) {
    throw new LaneError("error", `create parent directory for '${targetPath}': ${probe.mkdirError}`);
  }

  if (!githubSlug && !directCloneUrl) {
    throw new LaneError(
      "error",
      `Cannot clone '${project}' from GitHub: expected 'owner/name' format`,
    );
  }
  if (!probe.cloned) {
    const triedUrl = probe.cloneUrl || directCloneUrl;
    throw new LaneError(
      "error",
      gitDetail(`git clone '${triedUrl}' into '${targetPath}'${protocolNote}`, {
        code: probe.cloneCode ?? 1,
        stdout: probe.cloneStdout ?? "",
        stderr: probe.cloneStderr ?? "",
      }),
    );
  }
}

/**
 * @param {Io} local
 * @param {string} localRepo
 * @param {string} branch
 * @returns {Promise<boolean>}
 */
async function isBranchCheckedOutLocally(local, localRepo, branch) {
  const worktrees = await worktreeList(local, localRepo);
  const fullRef = `refs/heads/${branch}`;
  for (const wt of worktrees) {
    if (wt.bare) continue;
    if (wt.branch === branch) return true;
    if (wt.detached) {
      const wtGitDir = await probeGitDir(local, wt.path);
      if (!wtGitDir) continue;
      for (const rel of ["rebase-merge/head-name", "rebase-apply/head-name"]) {
        const headName = await local.read(`${wtGitDir}/${rel}`);
        if (headName && headName.trim() === fullRef) {
          return true;
        }
      }
    }
  }
  return false;
}

/**
 * @param {string} branch
 * @param {"hydrate" | "keepBranch"} mode
 * @param {string} handle
 * @param {string} host
 * @returns {never}
 */
function throwDivergedBranch(branch, mode, handle, host) {
  if (mode === "keepBranch") {
    throw new LaneError(
      "error",
      `Local branch '${branch}' has diverged from '${handle}' on '${host}'; nothing was removed. Rename it, or pass --force to keep only the remote branch`,
    );
  }
  throw new LaneError(
    "error",
    `Local branch '${branch}' has commits that '${handle}' on '${host}' lacks; rename or delete it, then try again`,
  );
}

/**
 * @param {string} branch
 * @param {"hydrate" | "keepBranch"} mode
 * @param {string} handle
 * @param {string} host
 * @returns {never}
 */
function throwCheckedOutBranch(branch, mode, handle, host) {
  if (mode === "keepBranch") {
    throw new LaneError(
      "error",
      `Branch '${branch}' is checked out locally and behind '${handle}' on '${host}'; nothing was removed`,
    );
  }
  throw new LaneError(
    "error",
    `Branch '${branch}' is checked out in a local worktree; remove that worktree first`,
  );
}

/**
 * Push a remote host's lane branch to `origin`, fetch it into `localRepo`, and update
 * the local branch ref safely (refusing dirty host worktrees, in-progress operations,
 * wrong checked-out branch, diverged local branches, or checked-out branches per `mode`).
 *
 * @param {Io} hostIo
 * @param {Io} local
 * @param {{ hostWorktree: string, localRepo: string, branch: string, mode?: "hydrate" | "keepBranch", handle?: string, host?: string }} opts
 * @returns {Promise<{ created: boolean, head: string, createdLocal: boolean }>}
 */
export async function bringHome(hostIo, local, opts) {
  const {
    hostWorktree,
    localRepo,
    branch,
    mode = "hydrate",
    handle = branch,
    host = "remote",
  } = opts;

  const status = await isClean(hostIo, hostWorktree);
  const dirty = [...new Set([...status.staged, ...status.unstaged, ...status.untracked])];
  if (dirty.length > 0) {
    throw new LaneError(
      "error",
      `Remote worktree '${hostWorktree}' has uncommitted or untracked changes:\n${dirty.join("\n")}`,
    );
  }

  const hostGitDir = await gitDir(hostIo, hostWorktree);
  const opCheck = await hostIo.exec(["node", "-e", IN_PROGRESS_OP_SCRIPT, "--", hostGitDir]);
  if (opCheck.code !== 0) {
    throw new LaneError("error", gitDetail(`inspect git state in '${hostWorktree}'`, opCheck));
  }
  const inProgress = opCheck.stdout.trim();
  if (inProgress) {
    throw new LaneError(
      "error",
      `Remote worktree '${hostWorktree}' has an in-progress ${inProgress}; finish or abort it first`,
    );
  }

  const hostBranch = await currentBranch(hostIo, hostWorktree);
  if (hostBranch !== branch) {
    throw new LaneError(
      "error",
      `Remote worktree '${hostWorktree}' is on '${hostBranch ?? "(detached HEAD)"}', not requested branch '${branch}'`,
    );
  }

  const headRes = await runGit(
    hostIo,
    hostWorktree,
    ["rev-parse", "--verify", `refs/heads/${branch}`],
    { readOnly: true },
  );
  if (headRes.code !== 0) {
    throw new LaneError("error", gitDetail(`git rev-parse refs/heads/${branch} in '${hostWorktree}'`, headRes));
  }
  const head = headRes.stdout.trim();

  const localTipRes = await runGit(
    local,
    localRepo,
    ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`],
    { readOnly: true },
  );
  const localTip = localTipRes.code === 0 ? localTipRes.stdout.trim() : null;
  const checkedOut = await isBranchCheckedOutLocally(local, localRepo, branch);

  if (mode === "hydrate" && checkedOut) {
    throwCheckedOutBranch(branch, mode, handle, host);
  }

  if (localTip !== null && localTip !== head) {
    const shallowRes = await runGit(
      hostIo,
      hostWorktree,
      ["rev-parse", "--is-shallow-repository"],
      { readOnly: true },
    );
    const isShallow = shallowRes.code === 0 && shallowRes.stdout.trim() === "true";
    if (!isShallow) {
      const hostAnc = await runGit(
        hostIo,
        hostWorktree,
        ["merge-base", "--is-ancestor", localTip, head],
        { readOnly: true },
      );
      if (hostAnc.code !== 0) {
        throwDivergedBranch(branch, mode, handle, host);
      }
      if (checkedOut) {
        throwCheckedOutBranch(branch, mode, handle, host);
      }
    }
  }

  const origin = await runGit(hostIo, hostWorktree, ["remote", "get-url", "--push", "origin"], { readOnly: true });
  if (origin.code !== 0) throw new LaneError("error", gitDetail("git remote get-url --push origin", origin));
  const ownershipId = createHash("sha256").update(origin.stdout).update("\0").update(branch).digest("hex");
  const pendingRef = `refs/worktree/lane-bring-home/${ownershipId}`;
  const pending = await runGit(hostIo, hostWorktree, ["rev-parse", "--verify", "--quiet", pendingRef], { readOnly: true });
  if (pending.code !== 0 && pending.code !== 1) {
    throw new LaneError("error", gitDetail("read pending origin branch ownership", pending));
  }
  const pendingHead = pending.code === 0 ? pending.stdout.trim() : null;

  const lsRes = await runGit(
    hostIo,
    hostWorktree,
    ["ls-remote", "--heads", "origin", `refs/heads/${branch}`],
    { readOnly: true },
  );
  if (lsRes.code !== 0) {
    throw new LaneError("error", gitDetail(`git ls-remote origin '${branch}'`, lsRes));
  }
  /** @type {string | null} */
  let remoteBefore = null;
  for (const line of lsRes.stdout.replaceAll("\r\n", "\n").split("\n")) {
    if (!line.trim()) continue;
    const [sha, fullRef] = line.split("\t");
    if (sha && fullRef === `refs/heads/${branch}`) {
      remoteBefore = sha.trim();
      break;
    }
  }
  let ownedHead = pendingHead === remoteBefore ? pendingHead : null;
  if (pendingHead !== null) {
    const claim = await runGit(hostIo, hostWorktree, ["update-ref", "-d", pendingRef, pendingHead]);
    if (claim.code !== 0) throw new LaneError("error", gitDetail("claim pending origin branch ownership", claim));
  }

  const tmpFetchRef = `refs/lane-tmp/bring-${process.pid}-${randomBytes(6).toString("hex")}`;
  let pushedNew = false;
  try {
    if (remoteBefore !== head) {
      const refspec = `${head}:refs/heads/${branch}`;
      const pushRes = await runGit(hostIo, hostWorktree, [
        "push",
        "--porcelain",
        "origin",
        refspec,
      ]);
      const records = pushRes.stdout.split(/\r?\n/).map(line => line.split("\t"));
      const status = records.find(([, ref]) => ref === refspec);
      pushedNew = status?.[0] === "*";
      if (pushRes.code === 0 || (status && status[0] !== "!")) {
        const range = status?.[0] === " " && /^([0-9a-f]{4,})\.\.([0-9a-f]{4,})$/.exec(status[2]);
        const advancedOwnedTip = range && ownedHead?.startsWith(range[1]) && head.startsWith(range[2]);
        ownedHead = pushedNew || advancedOwnedTip ? head : null;
      }
      if (pushRes.code !== 0) {
        const rejected = records.filter(([flag]) => flag === "!").map(parts => parts.join("\t"));
        const detail = gitDetail(`git push origin refs/heads/${branch}`, pushRes);
        throw new LaneError("error", [detail, ...(pushRes.stderr.trim() ? rejected : [])].join("\n"));
      }
    }
    const created = ownedHead !== null;
    const fetchRes = await runGit(local, localRepo, [
      "fetch",
      "--no-tags",
      "origin",
      `+refs/heads/${branch}:${tmpFetchRef}`,
    ]);
    if (fetchRes.code !== 0) {
      throw new LaneError("error", gitDetail(`git fetch origin refs/heads/${branch}`, fetchRes));
    }
    const fetchHeadRes = await runGit(local, localRepo, ["rev-parse", tmpFetchRef], { readOnly: true });
    if (fetchHeadRes.code !== 0) {
      throw new LaneError("error", gitDetail(`git rev-parse ${tmpFetchRef}`, fetchHeadRes));
    }
    const fetchedHead = fetchHeadRes.stdout.trim();
    if (fetchedHead !== head) {
      throw new LaneError(
        "error",
        `Fetched commit '${fetchedHead}' for '${branch}' does not match host HEAD '${head}'`,
      );
    }

    const freshLocalTipRes = await runGit(
      local,
      localRepo,
      ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`],
      { readOnly: true },
    );
    const currentLocalTip = freshLocalTipRes.code === 0 ? freshLocalTipRes.stdout.trim() : null;
    const currentCheckedOut = await isBranchCheckedOutLocally(local, localRepo, branch);
    if (currentLocalTip === null) {
      if (mode === "hydrate" && currentCheckedOut) {
        throwCheckedOutBranch(branch, mode, handle, host);
      }
      const createRef = await runGit(local, localRepo, [
        "update-ref",
        `refs/heads/${branch}`,
        head,
        "",
      ]);
      if (createRef.code !== 0) {
        throw new LaneError("error", gitDetail(`git update-ref refs/heads/${branch}`, createRef));
      }
      return { created, head, createdLocal: true };
    }

    if (currentLocalTip === head) {
      if (mode === "hydrate" && currentCheckedOut) {
        throwCheckedOutBranch(branch, mode, handle, host);
      }
      return { created, head, createdLocal: false };
    }

    const ancRes = await runGit(
      local,
      localRepo,
      ["merge-base", "--is-ancestor", currentLocalTip, head],
      { readOnly: true },
    );
    if (ancRes.code === 1) {
      throwDivergedBranch(branch, mode, handle, host);
    }
    if (ancRes.code !== 0) {
      throw new LaneError(
        "error",
        gitDetail(`git merge-base --is-ancestor '${currentLocalTip}' '${head}'`, ancRes),
      );
    }

    if (currentCheckedOut) {
      throwCheckedOutBranch(branch, mode, handle, host);
    }

    const updateRes = await runGit(local, localRepo, [
      "update-ref",
      `refs/heads/${branch}`,
      head,
      currentLocalTip,
    ]);
    if (updateRes.code !== 0) {
      throw new LaneError("error", gitDetail(`git update-ref refs/heads/${branch}`, updateRes));
    }
    return { created, head, createdLocal: false };
  } catch (err) {
    let failure = err instanceof Error ? err.message : String(err);
    if (pushedNew) {
      try {
        const rollback = await runGit(hostIo, hostWorktree, [
          "push",
          "--no-follow-tags",
          "origin",
          `--force-with-lease=refs/heads/${branch}:${head}`,
          `:refs/heads/${branch}`,
        ]);
        if (rollback.code !== 0) throw new Error(gitDetail("git push", rollback));
        ownedHead = null;
      } catch (rollbackError) {
        failure += `\nCreated '${branch}' on origin at ${head}, but rollback failed: ${rollbackError}`;
      }
    }
    if (ownedHead !== null) {
      try {
        const saved = await runGit(hostIo, hostWorktree, ["update-ref", pendingRef, ownedHead, ""]);
        if (saved.code !== 0) throw new Error(gitDetail("git update-ref", saved));
      } catch (saveError) {
        failure += `\nCould not record pending ownership of '${branch}' at ${ownedHead}: ${saveError}`;
      }
      throw new LaneError("error", failure);
    }
    throw err;
  } finally {
    await runGit(local, localRepo, ["update-ref", "-d", tmpFetchRef]).catch(() => {});
  }
}

/**
 * Idempotently delete a branch on `origin`.
 *
 * @param {Io} io
 * @param {string} repo
 * @param {string} branch
 * @returns {Promise<void>}
 */
export async function dropRemoteBranch(io, repo, branch) {
  const lsRes = await runGit(
    io,
    repo,
    ["ls-remote", "--heads", "origin", `refs/heads/${branch}`],
    { readOnly: true },
  );
  if (lsRes.code === 0 && lsRes.stdout.trim().length === 0) {
    return;
  }

  const delRes = await runGit(io, repo, ["push", "origin", "--delete", branch]);
  if (delRes.code === 0) return;
  if (/remote ref does not exist/i.test(delRes.stderr)) return;
  throw new LaneError("error", gitDetail(`git push origin --delete '${branch}'`, delRes));
}

/**
 * Merge `branch` into the current branch of `worktree`.
 *
 * @param {Io} io
 * @param {string} worktree
 * @param {string} branch
 * @param {{ squash?: boolean, noEdit?: boolean, ffOnly?: boolean }} [opts]
 * @returns {Promise<void>}
 */
export async function mergeInWorktree(io, worktree, branch, opts = {}) {
  /** @type {string[]} */
  const args = ["merge"];
  if (opts?.squash) args.push("--squash");
  if (opts?.noEdit) args.push("--no-edit");
  if (opts?.ffOnly) args.push("--ff-only");
  args.push(branch);
  const res = await runGit(io, worktree, args);
  if (res.code !== 0) {
    throw new LaneError("error", gitDetail(`git merge '${branch}'`, res));
  }
}

/**
 * Abort an in-progress merge in `worktree`.
 *
 * @param {Io} io
 * @param {string} worktree
 * @returns {Promise<void>}
 */
export async function abortMerge(io, worktree) {
  const res = await runGit(io, worktree, ["merge", "--abort"]);
  if (res.code !== 0) {
    throw new LaneError("error", gitDetail("git merge --abort", res));
  }
}

/**
 * Rebase the current branch of `worktree` onto `base`.
 *
 * @param {Io} io
 * @param {string} worktree
 * @param {string} base
 * @returns {Promise<void>}
 */
export async function rebaseOnto(io, worktree, base) {
  const res = await runGit(io, worktree, ["rebase", base]);
  if (res.code !== 0) {
    throw new LaneError("error", gitDetail(`git rebase '${base}'`, res));
  }
}

/**
 * Switch the checked-out branch in `worktree`.
 *
 * @param {Io} io
 * @param {string} worktree
 * @param {string} branch
 * @returns {Promise<void>}
 */
export async function switchBranch(io, worktree, branch) {
  const res = await runGit(io, worktree, ["switch", branch]);
  if (res.code !== 0) {
    throw new LaneError("error", gitDetail(`git switch '${branch}'`, res));
  }
}

/**
 * Reset `worktree` hard to `ref`.
 *
 * @param {Io} io
 * @param {string} worktree
 * @param {string} ref
 * @returns {Promise<void>}
 */
export async function resetHard(io, worktree, ref) {
  const res = await runGit(io, worktree, ["reset", "--hard", ref]);
  if (res.code !== 0) {
    throw new LaneError("error", gitDetail(`git reset --hard '${ref}'`, res));
  }
}

/**
 * Create a stash in `worktree` and return its commit SHA, or `null` if nothing was stashed.
 *
 * @param {Io} io
 * @param {string} worktree
 * @param {{ includeUntracked?: boolean, message?: string }} [opts]
 * @returns {Promise<string | null>}
 */
export async function stashPush(io, worktree, opts = {}) {
  const beforeRes = await runGit(
    io,
    worktree,
    ["rev-parse", "--verify", "--quiet", "refs/stash"],
    { readOnly: true },
  );
  const before = beforeRes.code === 0 ? beforeRes.stdout.trim() : null;

  /** @type {string[]} */
  const args = ["stash", "push"];
  if (opts?.includeUntracked) args.push("--include-untracked");
  if (opts?.message) args.push("-m", opts.message);
  const pushRes = await runGit(io, worktree, args);
  if (pushRes.code !== 0) {
    throw new LaneError("error", gitDetail("git stash push", pushRes));
  }

  const afterRes = await runGit(
    io,
    worktree,
    ["rev-parse", "--verify", "--quiet", "refs/stash"],
    { readOnly: true },
  );
  const after = afterRes.code === 0 ? afterRes.stdout.trim() : null;
  if (!after || after === before) return null;
  return after;
}

/**
 * Apply a stash entry with `--index`.
 *
 * @param {Io} io
 * @param {string} worktree
 * @param {string} ref
 * @returns {Promise<void>}
 */
export async function stashApply(io, worktree, ref) {
  const res = await runGit(io, worktree, ["stash", "apply", "--index", ref]);
  if (res.code !== 0) {
    throw new LaneError("error", gitDetail(`git stash apply --index '${ref}'`, res));
  }
}
