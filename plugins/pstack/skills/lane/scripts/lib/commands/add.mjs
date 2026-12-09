import { spawn } from "node:child_process";
import { accessSync, constants as fsConstants, fstatSync, statSync } from "node:fs";
import { rm } from "node:fs/promises";
import { basename, isAbsolute, join, resolve } from "node:path";
import {
  extractExecutableStem,
  parseAgentCommand,
  prepareFork,
  resolveAgent,
  splitShellWords,
} from "../agents.mjs";
import {
  briefFlags,
  foreachFromFrontmatter,
  loadBrief,
  renderBrief,
} from "../brief.mjs";
import { UsageError } from "../cli.mjs";
import { hostFor, resolvePlacement } from "../config.mjs";
import { detectMux, selectDriver } from "../drivers/select.mjs";
import { LaneError } from "../errors.mjs";
import {
  resolveFileOperations,
  sendFiles,
  symlinkClaudeLocalMd,
  syncFiles,
} from "../files.mjs";
import {
  branchExists,
  cloneIfMissing,
  currentBranch,
  ensurePushed,
  fetchRemote,
  inspectPath,
  isClean,
  isValidBranchName,
  listRemotes,
  localBranchExists,
  mainWorktreeRoot,
  normalizeGitPath,
  parseRemoteBranchSpec,
  remoteUrl,
  repoRoot,
  resolveBase,
  stashApply,
  stashPush,
  worktreeAdd,
  worktreeList,
} from "../git.mjs";
import { parsePrRef, prByNumber } from "../github.mjs";
import { runHooks } from "../hooks.mjs";
import {
  assertFree,
  branchName as deriveBranchName,
  clonePath,
  deriveHandle,
  projectOf,
  readLane,
  sessionName,
  validateParentSession,
  worktreePath,
  writeLane,
  writePointer,
} from "../lanes.mjs";
import {
  classifyPaneCommand,
  resolvePaneConfiguration,
  startSession,
  validatePanesConfig,
  validatePromptConsumption,
  validateWindowsConfig,
} from "../session.mjs";
import { removeLane } from "../teardown.mjs";
import { preapprove } from "../trust.mjs";

/**
 * @typedef {import("../types.mjs").AgentLaunch} AgentLaunch
 * @typedef {import("../types.mjs").Command} Command
 * @typedef {import("../types.mjs").Config} Config
 * @typedef {import("../types.mjs").Context} Context
 * @typedef {import("../types.mjs").Io} Io
 * @typedef {import("../types.mjs").Lane} Lane
 * @typedef {import("../types.mjs").LaneDriver} LaneDriver
 * @typedef {import("../types.mjs").SessionLayout} SessionLayout
 */

/**
 * @typedef {object} AddOptions
 * @property {string | null} branch
 * @property {string | null} pr
 * @property {boolean} autoName
 * @property {string | null} base
 * @property {string | null} name
 * @property {string | null} targetName
 * @property {string | null} parentSession
 * @property {string | null} prompt
 * @property {string | null} promptFile
 * @property {boolean} promptEditor
 * @property {boolean} promptFileOnly
 * @property {boolean} noHooks
 * @property {boolean} noFileOps
 * @property {boolean} noPaneCmds
 * @property {boolean} background
 * @property {boolean} openIfExists
 * @property {boolean} withChanges
 * @property {boolean} patch
 * @property {boolean} includeUntracked
 * @property {string[]} agents
 * @property {number | null} count
 * @property {string | null} foreachRaw
 * @property {string} branchTemplate
 * @property {number | null} maxConcurrent
 * @property {boolean | string | null} remote
 * @property {boolean} local
 * @property {string | null} layout
 * @property {boolean} continueAgent
 * @property {boolean | string | null} fork
 * @property {boolean} wait
 * @property {"window" | "session" | null} mode
 * @property {boolean} sessionMode
 * @property {boolean} dryRun
 * @property {boolean} headless
 * @property {boolean} json
 * @property {string | null} configFile
 * @property {string | null} mux
 */

/**
 * @typedef {object} WorktreeSpec
 * @property {string | null} branch
 * @property {string | null} agent
 * @property {number | null} num
 * @property {number} index
 * @property {Record<string, string>} foreachVars
 * @property {Record<string, unknown>} templateVars
 */

/**
 * @typedef {object} ProvisionedState
 * @property {boolean} createdWorktree
 * @property {boolean} createdBranch
 * @property {boolean} changesMoved
 * @property {string | null} stashSha
 * @property {string | null} worktree
 * @property {string | null} branch
 * @property {string} host
 * @property {Lane | null} lane
 */

export const DEFAULT_BRANCH_TEMPLATE =
  "{{ base_name }}{% if agent %}-{{ agent | slugify }}{% endif %}{% for key in foreach_vars %}-{{ foreach_vars[key] | slugify }}{% endfor %}{% if num %}-{{ num }}{% endif %}";

const DEFAULT_AUTO_NAME_SYSTEM_PROMPT =
  "Generate a short, descriptive kebab-case git branch name (2-5 lowercase words separated by hyphens) for the following task. Output ONLY the branch name with no backticks, quotes, or explanation.";

const FOREACH_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[A-Za-z]/g;

const REMOTE_PREPARE_SCRIPT = [
  "(()=>{",
  'const fs=require("node:fs"),{spawnSync}=require("node:child_process");',
  "const p=JSON.parse(process.argv[1]);",
  'const env=Object.assign({},process.env,{GIT_TERMINAL_PROMPT:"0"});',
  "const opts={encoding:\"utf8\",env,maxBuffer:64*1024*1024};",
  'const git=(a)=>spawnSync("git",["-C",p.repo,...a],opts);',
  'const gitRo=(a)=>spawnSync("git",["--no-optional-locks","-C",p.repo,...a],opts);',
  'const write=(o)=>process.stdout.write(JSON.stringify(o));',
  'const clip=(s)=>String(s||"").trim().slice(-16384);',
  'const detail=(r)=>(clip(r.stderr)||clip(r.stdout)||("exit "+r.status));',
  'const fetched=git(["fetch","origin"]);',
  'if(fetched.error){write({spawnError:fetched.error.message||String(fetched.error)});return;}',
  'if(fetched.status!==0){write({fetchError:"git fetch origin: "+detail(fetched)});return;}',
  'let wtState="missing";',
  "try{const s=fs.lstatSync(p.wtDir);wtState=s.isDirectory()?(fs.readdirSync(p.wtDir).length===0?\"empty\":\"nonempty\"):\"file\";}catch(e){if(!e||e.code!==\"ENOENT\"){write({inspectError:String(e&&e.message||e)});return;}}",
  'if(wtState!=="missing"){write({wtState});return;}',
  'const brCheck=gitRo(["show-ref","--verify","--quiet","refs/heads/"+p.branch]);',
  'if(brCheck.error){write({spawnError:brCheck.error.message||String(brCheck.error)});return;}',
  "const branchExisted=brCheck.status===0;",
  "const out={wtState,branchExisted};",
  "if(p.remoteBranchSpec){",
  '  const ref="refs/remotes/"+p.remoteBranchSpec.remote+"/"+p.remoteBranchSpec.branch;',
  '  const refCheck=gitRo(["rev-parse","--verify","--quiet",ref]);',
  '  if(refCheck.error){write({spawnError:refCheck.error.message||String(refCheck.error)});return;}',
  "  if(refCheck.status!==0){",
  '    const rf=git(["fetch",p.remoteBranchSpec.remote,"refs/heads/"+p.remoteBranchSpec.branch+":"+ref]);',
  '    if(rf.error){write({spawnError:rf.error.message||String(rf.error)});return;}',
  '    if(rf.status!==0){write({fetchError:"git fetch "+p.remoteBranchSpec.remote+": "+detail(rf)});return;}',
  "  }",
  "  if(branchExisted){",
  '    const ls=gitRo(["rev-parse","--verify","--quiet","refs/heads/"+p.branch]);',
  '    const rs=gitRo(["rev-parse","--verify","--quiet",ref]);',
  '    out.localSha=ls.status===0?String(ls.stdout||"").trim():null;',
  '    out.remoteSha=rs.status===0?String(rs.stdout||"").trim():null;',
  "  }",
  "}else if(!branchExisted){",
  '  out.originBaseExists=gitRo(["rev-parse","--verify","--quiet","refs/remotes/origin/"+p.base]).status===0;',
  '  out.baseExists=out.originBaseExists?false:gitRo(["rev-parse","--verify","--quiet",p.base]).status===0;',
  "}",
  "write(out);",
  "})();",
].join("");

/**
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function compareAscii(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * @param {number} ms
 * @returns {Promise<void>}
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * @param {Context} context
 * @returns {number}
 */
function pollIntervalMs(context) {
  const raw = context.env?.LANE_POLL_MS;
  if (typeof raw === "string" && /^\d+$/.test(raw)) {
    const parsed = Number(raw);
    if (parsed >= 1 && parsed <= 5000) return parsed;
  }
  return 100;
}

/**
 * @param {unknown} raw
 * @param {string} flagName
 * @returns {number | null}
 */
function parsePositiveIntFlag(raw, flagName) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string" || !/^[1-9]\d*$/.test(raw.trim())) {
    throw new UsageError(`invalid value "${String(raw)}" for --${flagName}: expected a positive integer`);
  }
  const n = Number(raw.trim());
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new UsageError(`invalid value "${String(raw)}" for --${flagName}: expected a positive integer`);
  }
  return n;
}

/**
 * Parse and validate CLI arguments into a normalized `AddOptions` domain object.
 *
 * @param {Record<string, unknown>} args
 * @returns {AddOptions}
 */
export function parseAndValidateOptions(args) {
  const f = /** @type {Record<string, unknown>} */ (args.flags ?? {});
  const p = /** @type {Record<string, unknown>} */ (args.positionals ?? {});

  const rawMode = f.mode;
  /** @type {"window" | "session" | null} */
  let mode = null;
  if (rawMode !== undefined && rawMode !== null) {
    if (rawMode !== "window" && rawMode !== "session") {
      throw new UsageError(`invalid value "${String(rawMode)}" for --mode: expected "window" or "session"`);
    }
    mode = rawMode;
  }

  const sessionMode = Boolean(f.session);
  const count = parsePositiveIntFlag(f.count, "count");
  const maxConcurrent = parsePositiveIntFlag(f["max-concurrent"], "max-concurrent");

  const prompt = typeof f.prompt === "string" ? f.prompt : null;
  const promptFile = typeof f["prompt-file"] === "string" ? f["prompt-file"] : null;
  const promptEditor = Boolean(f["prompt-editor"]);
  const promptFileOnly = Boolean(f["prompt-file-only"]);

  const pr = typeof f.pr === "string" ? f.pr : null;
  const autoName = Boolean(f["auto-name"]);
  const base = typeof f.base === "string" ? f.base : null;
  const name = typeof f.name === "string" ? f.name : null;
  const targetName = typeof f["target-name"] === "string" ? f["target-name"] : null;
  const parentSession = typeof f["parent-session"] === "string" ? f["parent-session"] : null;
  const noHooks = Boolean(f["no-hooks"]);
  const noFileOps = Boolean(f["no-file-ops"]);
  const noPaneCmds = Boolean(f["no-pane-cmds"]);
  const background = Boolean(f.background);
  const openIfExists = Boolean(f["open-if-exists"]);
  const withChanges = Boolean(f["with-changes"]);
  const patch = Boolean(f.patch);
  const includeUntracked = Boolean(f["include-untracked"]);
  const agents = Array.isArray(f.agent)
    ? f.agent.filter((v) => typeof v === "string")
    : [];
  const foreachRaw = typeof f.foreach === "string" ? f.foreach : null;
  const branchTemplate =
    typeof f["branch-template"] === "string" ? f["branch-template"] : DEFAULT_BRANCH_TEMPLATE;
  const remote =
    f.remote === true || typeof f.remote === "string" ? f.remote : null;
  const local = Boolean(f.local);
  const layout = typeof f.layout === "string" ? f.layout : null;
  const continueAgent = Boolean(f.continue);
  const fork =
    f.fork === true || typeof f.fork === "string" ? f.fork : null;
  const wait = Boolean(f.wait);
  const dryRun = Boolean(f["dry-run"]);
  const headless = Boolean(f.headless);
  const json = Boolean(f.json);
  const configFile = typeof f.config === "string" ? f.config : null;
  const mux = typeof f.mux === "string" ? f.mux : null;
  const branch = typeof p.branch === "string" && p.branch.length > 0 ? p.branch : null;

  if (mode !== null && sessionMode) {
    throw new UsageError("the argument '--mode <MODE>' cannot be used with '--session'");
  }
  if (remote !== null && local) {
    throw new UsageError("the argument '--remote' cannot be used with '--local'");
  }
  const promptSources = Number(prompt !== null) + Number(promptFile !== null) + Number(promptEditor);
  if (promptSources > 1) {
    throw new UsageError("cannot specify more than one of --prompt, --prompt-file, and --prompt-editor");
  }
  if (continueAgent && fork !== null) {
    throw new UsageError("the argument '--continue' cannot be used with '--fork'");
  }
  if (json && !headless) {
    throw new UsageError("the argument '--json' requires '--headless'");
  }
  if (patch && !withChanges) {
    throw new UsageError("the argument '--patch' requires '--with-changes'");
  }
  if (includeUntracked && !withChanges) {
    throw new UsageError("the argument '--include-untracked' requires '--with-changes'");
  }
  if (patch && includeUntracked) {
    throw new UsageError("the argument '--patch' cannot be used with '--include-untracked'");
  }
  if (count !== null && foreachRaw !== null) {
    throw new UsageError("the argument '--count' cannot be used with '--foreach'");
  }
  if (agents.length > 0 && foreachRaw !== null) {
    throw new UsageError("the argument '--agent' cannot be used with '--foreach'");
  }
  if (agents.length > 0 && layout !== null) {
    throw new UsageError("the argument '--agent' cannot be used with '--layout'");
  }
  if (pr !== null && autoName) {
    throw new UsageError("the argument '--pr' cannot be used with '--auto-name'");
  }
  if (pr !== null && base !== null) {
    throw new UsageError("the argument '--pr <NUMBER|URL>' cannot be used with '--base <BASE>'");
  }

  return {
    branch,
    pr,
    autoName,
    base,
    name,
    targetName,
    parentSession,
    prompt,
    promptFile,
    promptEditor,
    promptFileOnly,
    noHooks,
    noFileOps,
    noPaneCmds,
    background,
    openIfExists,
    withChanges,
    patch,
    includeUntracked,
    agents,
    count,
    foreachRaw,
    branchTemplate,
    maxConcurrent,
    remote,
    local,
    layout,
    continueAgent,
    fork,
    wait,
    mode: sessionMode ? "session" : mode,
    sessionMode,
    dryRun,
    headless,
    json,
    configFile,
    mux,
  };
}

const MAX_STDIN_BYTES = 10 * 1024 * 1024;

/**
 * @param {Context & { stdin?: string }} context
 * @returns {Promise<string>}
 */
async function readPipedStdin(context) {
  if (typeof context.stdin === "string") {
    return context.stdin;
  }
  if (process.stdin.isTTY) {
    return "";
  }
  try {
    const st = fstatSync(0);
    if (!st.isFile() && !st.isFIFO() && !st.isSocket()) {
      return "";
    }
  } catch {
    return "";
  }

  let data = "";
  let totalBytes = 0;
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    const text = typeof chunk === "string" ? chunk : String(chunk);
    totalBytes += Buffer.byteLength(text, "utf8");
    if (totalBytes > MAX_STDIN_BYTES) {
      throw new LaneError("error", "Piped stdin exceeds 10MB limit");
    }
    data += text;
  }
  return data;
}

/**
 * Parse newline-delimited stdin rows into foreach-style variable maps.
 * Empty / whitespace-only lines are ignored. JSON object lines expand keys into row variables.
 *
 * @param {string} rawText
 * @returns {Array<Record<string, string>>}
 */
export function parseStdinRows(rawText) {
  if (typeof rawText !== "string" || rawText.trim().length === 0) {
    return [];
  }

  /** @type {Array<Record<string, string>>} */
  const rows = [];
  for (const rawLine of rawText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;

    if (line.startsWith("{")) {
      try {
        const parsed = JSON.parse(line);
        if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
          /** @type {Record<string, string>} */
          const row = {};
          const keys = Object.keys(parsed).sort(compareAscii);
          for (const key of keys) {
            const val = parsed[key];
            if (val === null || val === undefined) {
              row[key] = "";
            } else if (typeof val === "string") {
              row[key] = val;
            } else if (typeof val === "number" || typeof val === "boolean") {
              row[key] = String(val);
            } else {
              row[key] = JSON.stringify(val);
            }
          }
          if (!Object.hasOwn(row, "input")) {
            row.input = line;
          }
          rows.push(row);
          continue;
        }
      } catch {
      }
    }

    rows.push({ input: line });
  }
  return rows;
}

/**
 * Parse `--foreach` matrix string `"k1:v1,v2;k2:x1,x2"` into positionally zipped rows with sorted keys.
 *
 * @param {string} raw
 * @returns {Array<Record<string, string>>}
 */
export function parseForeachMatrix(raw) {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new LaneError("error", "--foreach value cannot be empty");
  }

  const segments = raw.split(";");
  /** @type {Map<string, string[]>} */
  const columns = new Map();

  for (const seg of segments) {
    const trimmed = seg.trim();
    if (trimmed.length === 0) {
      throw new LaneError("error", `Invalid --foreach syntax '${raw}': empty variable definition`);
    }
    const colon = trimmed.indexOf(":");
    if (colon <= 0) {
      throw new LaneError("error", `Invalid --foreach entry '${trimmed}': expected 'key:v1,v2'`);
    }
    const key = trimmed.slice(0, colon).trim();
    const rest = trimmed.slice(colon + 1);
    if (!FOREACH_KEY_RE.test(key)) {
      throw new LaneError("error", `Invalid --foreach variable name '${key}'`);
    }
    if (columns.has(key)) {
      throw new LaneError("error", `Duplicate --foreach variable '${key}'`);
    }

    const values = rest.split(",").map((v) => v.trim());
    if (values.length === 0 || values.some((v) => v.length === 0)) {
      throw new LaneError("error", `Invalid --foreach values for '${key}': values cannot be empty`);
    }
    columns.set(key, values);
  }

  const keys = [...columns.keys()].sort(compareAscii);
  const expectedLen = /** @type {string[]} */ (columns.get(keys[0])).length;
  for (const key of keys) {
    const list = /** @type {string[]} */ (columns.get(key));
    if (list.length !== expectedLen) {
      throw new LaneError(
        "error",
        `All --foreach variables must have the same number of values (expected ${expectedLen}, but '${key}' has ${list.length})`,
      );
    }
  }

  /** @type {Array<Record<string, string>>} */
  const rows = [];
  for (let i = 0; i < expectedLen; i++) {
    /** @type {Record<string, string>} */
    const row = {};
    for (const key of keys) {
      row[key] = /** @type {string[]} */ (columns.get(key))[i];
    }
    rows.push(row);
  }
  return rows;
}

/**
 * @param {string} agentSpec
 * @returns {string}
 */
function agentLabelForTemplate(agentSpec) {
  try {
    const parsed = parseAgentCommand(agentSpec);
    const stem = extractExecutableStem(parsed.program);
    if (stem) return stem;
  } catch {}
  return agentSpec;
}

/**
 * Expand options + matrix rows into one `WorktreeSpec` per lane to create.
 *
 * @param {{
 *   baseName: string | null,
 *   agents: string[],
 *   count: number | null,
 *   foreachRows: Array<Record<string, string>>,
 *   branchTemplate: string,
 * }} opts
 * @returns {{ isMulti: boolean, specs: WorktreeSpec[] }}
 */
export function generateWorktreeSpecs(opts) {
  const { baseName, agents, count, foreachRows, branchTemplate } = opts;
  const hasForeach = foreachRows.length > 0;
  const hasCount = count !== null;
  const hasMultiAgents = agents.length > 1;
  const isMulti = hasForeach || hasCount || hasMultiAgents;

  if (!isMulti) {
    const singleAgent = agents.length === 1 ? agents[0] : null;
    const agentLabel = singleAgent ? agentLabelForTemplate(singleAgent) : null;
    /** @type {Record<string, unknown>} */
    const templateVars = {
      base_name: baseName ?? "",
      agent: agentLabel,
      num: null,
      index: 1,
      foreach_vars: {},
    };
    return {
      isMulti: false,
      specs: [
        {
          branch: baseName,
          agent: singleAgent,
          num: null,
          index: 1,
          foreachVars: {},
          templateVars,
        },
      ],
    };
  }

  /** @type {WorktreeSpec[]} */
  const specs = [];

  if (hasForeach) {
    for (let i = 0; i < foreachRows.length; i++) {
      const row = foreachRows[i];
      const rowAgent = Object.hasOwn(row, "agent") && row.agent.length > 0 ? row.agent : null;
      const agentLabel = rowAgent ? agentLabelForTemplate(rowAgent) : null;

      /** @type {Record<string, string>} */
      const foreachVars = {};
      for (const key of Object.keys(row).sort(compareAscii)) {
        if (key === "agent" && rowAgent !== null) continue;
        foreachVars[key] = row[key];
      }

      /** @type {Record<string, unknown>} */
      const templateVars = {
        base_name: baseName ?? "",
        agent: agentLabel,
        num: null,
        index: i + 1,
        foreach_vars: foreachVars,
        ...row,
      };
      if (rowAgent !== null) {
        templateVars.agent = agentLabel;
      }

      const branch = baseName !== null ? renderBrief(branchTemplate, templateVars).trim() : null;
      specs.push({
        branch,
        agent: rowAgent,
        num: null,
        index: i + 1,
        foreachVars,
        templateVars,
      });
    }
    return { isMulti: true, specs };
  }

  if (hasCount) {
    const singleAgent = agents.length === 1 ? agents[0] : null;
    const agentLabel = singleAgent ? agentLabelForTemplate(singleAgent) : null;
    for (let num = 1; num <= /** @type {number} */ (count); num++) {
      /** @type {Record<string, unknown>} */
      const templateVars = {
        base_name: baseName ?? "",
        agent: agentLabel,
        num,
        index: num,
        foreach_vars: {},
      };
      const branch = baseName !== null ? renderBrief(branchTemplate, templateVars).trim() : null;
      specs.push({
        branch,
        agent: singleAgent,
        num,
        index: num,
        foreachVars: {},
        templateVars,
      });
    }
    return { isMulti: true, specs };
  }

  for (let i = 0; i < agents.length; i++) {
    const agentSpec = agents[i];
    const agentLabel = agentLabelForTemplate(agentSpec);
    /** @type {Record<string, unknown>} */
    const templateVars = {
      base_name: baseName ?? "",
      agent: agentLabel,
      num: null,
      index: i + 1,
      foreach_vars: {},
    };
    const branch = baseName !== null ? renderBrief(branchTemplate, templateVars).trim() : null;
    specs.push({
      branch,
      agent: agentSpec,
      num: null,
      index: i + 1,
      foreachVars: {},
      templateVars,
    });
  }
  return { isMulti: true, specs };
}

/**
 * Clean raw LLM output into a candidate branch name.
 *
 * @param {string} raw
 * @returns {string}
 */
export function cleanBranchCandidate(raw) {
  let cleaned = raw.replace(ANSI_ESCAPE_RE, "").trim();
  const fenceMatch = /^```[a-zA-Z0-9_-]*\r?\n([\s\S]*?)\r?\n```$/.exec(cleaned);
  if (fenceMatch) {
    cleaned = fenceMatch[1].trim();
  }
  cleaned = cleaned.replace(/^`+|`+$/g, "").replace(/^["']+|["']+$/g, "").trim();
  return cleaned;
}

/**
 * Validate an auto-generated branch candidate against length, word count, and git ref rules.
 *
 * @param {Io} io
 * @param {string} repo
 * @param {string} candidate
 * @returns {Promise<boolean>}
 */
export async function validateGeneratedBranchName(io, repo, candidate) {
  if (!candidate || candidate.length === 0 || candidate.length > 80) {
    return false;
  }
  if (/[\r\n\s]/.test(candidate)) {
    return false;
  }
  const words = candidate.split(/[-_/]+/).filter((w) => w.length > 0);
  if (words.length === 0 || words.length > 8) {
    return false;
  }
  return isValidBranchName(io, repo, candidate);
}

/**
 * @param {string[]} argv
 * @param {string} stdinText
 * @param {{ cwd: string, env: Record<string, string>, timeoutMs?: number }} opts
 * @returns {Promise<{ code: number, stdout: string, stderr: string }>}
 */
function execWithStdin(argv, stdinText, opts) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(argv[0], argv.slice(1), {
        cwd: opts.cwd,
        env: opts.env,
        shell: false,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      reject(
        new LaneError(
          "error",
          `Failed to run auto-name command '${argv[0]}': ${err instanceof Error ? err.message : String(err)}`,
        ),
      );
      return;
    }

    /** @type {Buffer[]} */
    const stdoutChunks = [];
    /** @type {Buffer[]} */
    const stderrChunks = [];
    let settled = false;
    const timeoutMs = opts.timeoutMs ?? 60_000;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGTERM");
      reject(new LaneError("error", `Auto-name command '${argv[0]}' timed out`));
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on("data", (c) => stdoutChunks.push(c));
    child.stderr.on("data", (c) => stderrChunks.push(c));
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new LaneError("error", `Failed to run auto-name command '${argv[0]}': ${err.message}`));
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        code: code ?? 1,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    });

    child.stdin.on("error", () => {});
    child.stdin.end(stdinText, "utf8");
  });
}

/**
 * @param {Context} context
 * @param {string} repo
 * @param {Config} config
 * @param {AgentLaunch} agentLaunch
 * @param {string} briefText
 * @returns {Promise<string>}
 */
async function generateBranchName(context, repo, config, agentLaunch, briefText) {
  /** @type {string[]} */
  let argv;
  if (config.auto_name?.command) {
    argv = splitShellWords(config.auto_name.command);
    if (argv.length === 0) {
      throw new LaneError("error", "auto_name.command is empty");
    }
  } else if (Array.isArray(agentLaunch.nameCommand) && agentLaunch.nameCommand.length > 0) {
    argv = [...agentLaunch.nameCommand];
  } else {
    argv = ["llm"];
    if (config.auto_name?.model) {
      argv.push("-m", config.auto_name.model);
    }
  }

  const systemPrompt = config.auto_name?.system_prompt || DEFAULT_AUTO_NAME_SYSTEM_PROMPT;
  let lastBad = "";

  for (let attempt = 1; attempt <= 2; attempt++) {
    const input =
      attempt === 1
        ? `${systemPrompt}\n\n${briefText}\n`
        : `${systemPrompt}\n\nPrevious output '${lastBad}' was not a valid git branch name. Respond with ONLY a single valid kebab-case git branch name (no spaces, no markdown, no explanation).\n\n${briefText}\n`;

    const res = await execWithStdin(argv, input, {
      cwd: context.cwd,
      env: context.env,
    });
    if (res.code !== 0) {
      const detail = res.stderr.trim() || res.stdout.trim() || `exit ${res.code}`;
      throw new LaneError("error", `Auto-name command '${argv[0]}' failed: ${detail}`);
    }

    const candidate = cleanBranchCandidate(res.stdout);
    if (await validateGeneratedBranchName(context.local, repo, candidate)) {
      context.stdout.write(`  Branch: ${candidate}\n`);
      return candidate;
    }
    lastBad = candidate;
  }

  throw new LaneError(
    "error",
    `Auto-name failed to produce a valid git branch name after 2 attempts (last output: '${lastBad}')`,
  );
}

/**
 * Suffix a handle with the repository's project slug when a target name collides in another repo.
 *
 * @param {string} handle
 * @param {string} project
 * @returns {string}
 */
export function suffixTakenHandle(handle, project) {
  const repoPart = project.includes("/") ? project.slice(project.lastIndexOf("/") + 1) : project;
  const slug = repoPart
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  let suffix;
  if (slug.length === 0) {
    suffix = "repo-unnamed";
  } else if (/^\d+$/.test(slug)) {
    suffix = `repo-${slug}`;
  } else {
    suffix = slug;
  }
  return `${handle}-${suffix}`;
}

/**
 * @param {string} wtPath
 * @param {Config} config
 * @returns {string}
 */
function workingDirFor(wtPath, config) {
  const relDir = config.location?.relDir ?? "";
  if (!relDir) return wtPath;
  return `${normalizeGitPath(wtPath)}/${relDir.replace(/^\/+/, "")}`;
}

/**
 * Resolve the effective working directory inside an existing worktree, falling back
 * to the worktree root if the subproject directory does not exist on the checked-out base.
 *
 * @param {Io} io
 * @param {string} wtPath
 * @param {Config} config
 * @returns {Promise<string>}
 */
async function resolveWorkingDir(io, wtPath, config) {
  const candidate = workingDirFor(wtPath, config);
  if (normalizeGitPath(candidate) === normalizeGitPath(wtPath)) {
    return wtPath;
  }
  const state = await inspectPath(io, candidate);
  if (state === "missing" || state === "file") {
    return wtPath;
  }
  return candidate;
}

/**
 * @param {string} filePath
 * @param {boolean} isWin
 * @returns {boolean}
 */
function isExecutableFile(filePath, isWin) {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    if (!isWin) {
      accessSync(filePath, fsConstants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Validate that an explicitly requested `--agent` executable is available locally.
 * Skips shell expressions.
 *
 * @param {string} specAgent
 * @param {AgentLaunch} launch
 * @param {Record<string, string>} env
 * @param {Io["os"]} os
 * @param {string} cwd
 */
function validateExplicitAgentExecutable(specAgent, launch, env, os, cwd) {
  if (/[|&;`$()<>]/.test(specAgent)) {
    return;
  }
  const program = launch.argv?.[0];
  if (typeof program !== "string" || program.length === 0) {
    return;
  }

  const isWin = os === "windows";
  const pathDelimiter = isWin ? ";" : ":";
  const pathExts = isWin
    ? (launch.env?.PATHEXT ?? env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD")
        .split(";")
        .map((ext) => ext.trim())
        .filter((ext) => ext.length > 0)
    : [""];

  /**
   * @param {string} candidate
   * @returns {boolean}
   */
  const existsWithExts = (candidate) => {
    if (isExecutableFile(candidate, isWin)) return true;
    if (isWin && !/\.[A-Za-z0-9]+$/.test(candidate)) {
      for (const ext of pathExts) {
        if (isExecutableFile(`${candidate}${ext}`, true)) return true;
      }
    }
    return false;
  };

  if (
    isAbsolute(program) ||
    /^[A-Za-z]:[\\/]/.test(program) ||
    program.includes("/") ||
    program.includes("\\")
  ) {
    const resolved =
      isAbsolute(program) || /^[A-Za-z]:[\\/]/.test(program)
        ? program
        : resolve(cwd, program);
    if (!existsWithExts(resolved)) {
      throw new LaneError(
        "error",
        `Agent executable '${program}' not found or not executable. Check --agent or your agent configuration.`,
      );
    }
    return;
  }

  const launchPath = launch.env?.PATH ?? (isWin ? launch.env?.Path : undefined) ?? "";
  const envPath = env.PATH ?? (isWin ? env.Path : undefined) ?? "";
  const combinedPath = [launchPath, envPath].filter((p) => p.length > 0).join(pathDelimiter);
  for (const dir of combinedPath.split(pathDelimiter)) {
    if (!dir) continue;
    if (existsWithExts(join(dir, program))) {
      return;
    }
  }

  throw new LaneError(
    "error",
    `Agent executable '${program}' not found or not executable. Check --agent or your agent configuration.`,
  );
}

/**
 * @param {AddOptions} options
 * @param {boolean} isMulti
 * @param {string} host
 */
function validateHeadlessRestrictions(options, isMulti, host) {
  if (host !== "local") {
    throw new LaneError("error", "--headless cannot be used with remote placement");
  }
  if (isMulti) {
    throw new LaneError("error", "--headless only supports creating a single worktree");
  }
  /** @type {Array<[boolean, string]>} */
  const disallowed = [
    [options.agents.length > 0, "--agent"],
    [options.autoName, "--auto-name"],
    [options.targetName !== null, "--target-name"],
    [options.parentSession !== null, "--parent-session"],
    [options.openIfExists, "--open-if-exists"],
    [options.maxConcurrent !== null, "--max-concurrent"],
    [options.layout !== null, "--layout"],
    [options.fork !== null, "--fork"],
    [options.wait, "--wait"],
    [options.mode !== null, options.sessionMode ? "--session" : "--mode"],
    [options.dryRun, "--dry-run"],
    [options.background, "--background"],
    [options.noPaneCmds, "--no-pane-cmds"],
    [options.continueAgent, "--continue"],
    [options.withChanges, "--with-changes"],
    [options.prompt !== null || options.promptFile !== null || options.promptEditor || options.promptFileOnly, "prompt options"],
  ];
  for (const [present, label] of disallowed) {
    if (present) {
      throw new LaneError("error", `${label} cannot be used with --headless`);
    }
  }
}

/**
 * @param {AddOptions} options
 * @param {string} host
 */
function validateRemoteRestrictions(options, host) {
  /** @type {Array<[boolean, string]>} */
  const disallowed = [
    [options.pr !== null, "--pr"],
    [options.targetName !== null, "--target-name"],
    [options.openIfExists, "--open-if-exists"],
    [options.withChanges, "--with-changes"],
    [options.continueAgent, "--continue"],
    [options.fork !== null, "--fork"],
    [options.dryRun, "--dry-run"],
    [options.headless, "--headless"],
  ];
  for (const [present, label] of disallowed) {
    if (present) {
      throw new LaneError("error", `${label} is not supported for remote host '${host}'`);
    }
  }
}

/**
 * @param {AddOptions} options
 * @param {boolean} isMulti
 */
function validateWithChangesRestrictions(options, isMulti) {
  if (isMulti) {
    throw new LaneError("error", "--with-changes can only be used when creating a single worktree");
  }
  if (options.base !== null) {
    throw new LaneError("error", "--with-changes cannot be used with --base");
  }
  if (options.pr !== null) {
    throw new LaneError("error", "--with-changes cannot be used with --pr");
  }
  if (options.openIfExists) {
    throw new LaneError("error", "--with-changes cannot be used with --open-if-exists");
  }
}

/**
 * @param {Config} config
 * @param {AddOptions} options
 * @param {string} host
 * @param {"window" | "session" | null} [savedMode]
 * @returns {{ layout: SessionLayout, effectiveMode: "window" | "session" }}
 */
function resolveEffectiveLayout(config, options, host, savedMode = null) {
  const modeOverride = options.mode !== null;
  const baseMode = options.mode ?? savedMode ?? config.layout.mode;

  if (options.parentSession !== null && baseMode === "session") {
    throw new LaneError("error", "--parent-session cannot be used in session mode");
  }
  if (options.parentSession !== null) {
    validateParentSession(options.parentSession);
  }

  const keepSourceTab =
    host === "local" &&
    !modeOverride &&
    savedMode === null &&
    options.parentSession === null &&
    !config.layout.fromWindowsKey;

  const sessionGrouping = keepSourceTab ? config.layout.sessionGrouping : "none";
  const effectiveMode = sessionGrouping === "source_tab" ? "window" : baseMode;

  /** @type {SessionLayout} */
  const layout = {
    ...config.layout,
    mode: effectiveMode,
    sessionGrouping,
    promptFileOnly: Boolean(options.promptFileOnly || config.layout.promptFileOnly),
  };

  return { layout, effectiveMode };
}

/**
 * Validate layout and brief consumption before mutating disk or returning from `--dry-run`.
 *
 * @param {{
 *   layout: SessionLayout,
 *   effectiveMode: "window" | "session",
 *   launch: AgentLaunch | null,
 *   agents: Config["agents"],
 *   agentOpts: { resume?: boolean, env?: Record<string, string | undefined> },
 *   brief: string | null,
 *   runCommands: boolean,
 * }} opts
 */
function validateLayoutAndBrief(opts) {
  const { layout, effectiveMode, launch, agents, agentOpts, brief, runCommands } = opts;
  const rawWindows = Array.isArray(layout.windows) ? layout.windows : [];
  if (layout.fromWindowsKey) {
    if (effectiveMode !== "session") {
      throw new LaneError(
        "error",
        "'windows' configuration requires 'mode: session'. Add 'mode: session' to your config.",
      );
    }
    validateWindowsConfig(rawWindows);
  } else {
    if (effectiveMode === "window" && rawWindows.length > 1) {
      throw new LaneError(
        "error",
        "Window mode supports only a single window; use 'mode: session' for multiple windows.",
      );
    }
    for (const win of rawWindows) {
      validatePanesConfig(win.panes ?? []);
    }
  }

  const hasBrief = brief !== null && brief !== undefined;
  const deliverPrompt = hasBrief && !layout.promptFileOnly;
  if (deliverPrompt) {
    const normalizedWindows = rawWindows.length === 0 ? [{ name: null, panes: [] }] : rawWindows;
    const resolvedWindows = normalizedWindows.map((win) => ({
      name: win.name ?? null,
      panes: resolvePaneConfiguration(win.panes ?? [], launch),
    }));
    const classifiedWindows = resolvedWindows.map((win) =>
      win.panes.map((pane) =>
        runCommands ? classifyPaneCommand(pane.command, launch, agents, agentOpts) : { kind: "shell" },
      ),
    );
    const allResolvedPanes = resolvedWindows.flatMap((win) => win.panes);
    validatePromptConsumption(classifiedWindows, allResolvedPanes, launch, runCommands);
  }
}

/**
 * Run `--with-changes` preflight checks before dry-run return or any disk mutation.
 *
 * @param {Context} context
 * @param {string} sourceWorktree
 * @param {string} localMainRoot
 * @param {string} branch
 * @param {AddOptions} options
 */
async function validateWithChangesPreflight(context, sourceWorktree, localMainRoot, branch, options) {
  const cur = await currentBranch(context.local, sourceWorktree);
  if (!cur) {
    throw new LaneError("error", "Cannot use --with-changes from a detached HEAD");
  }
  if (await localBranchExists(context.local, localMainRoot, branch)) {
    throw new LaneError(
      "error",
      `Cannot use --with-changes with existing branch '${branch}'`,
    );
  }
  const status = await isClean(context.local, sourceWorktree);
  if (options.patch && status.staged.length > 0) {
    throw new LaneError(
      "error",
      "Cannot use --patch when there are staged changes; unstage them first",
    );
  }
  const hasChanges =
    status.staged.length > 0 ||
    status.unstaged.length > 0 ||
    (options.includeUntracked && status.untracked.length > 0);
  if (!hasChanges) {
    throw new LaneError("error", "No uncommitted changes to move");
  }
}

/**
 * @param {Io} io
 * @param {string} worktree
 * @param {string} message
 * @param {Record<string, string>} env
 * @returns {Promise<string | null>}
 */
async function stashPushPatch(io, worktree, message, env) {
  const beforeRes = await io.exec(["git", "-C", worktree, "rev-parse", "--verify", "--quiet", "refs/stash"]);
  const before = beforeRes.code === 0 ? beforeRes.stdout.trim() : null;

  await new Promise((resolve, reject) => {
    const child = spawn("git", ["-C", worktree, "stash", "push", "--patch", "-m", message], {
      cwd: worktree,
      env,
      stdio: "inherit",
    });
    child.on("error", (err) => reject(new LaneError("error", `git stash push --patch failed: ${err.message}`)));
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new LaneError("error", `git stash push --patch exited with status ${code}`));
      } else {
        resolve(undefined);
      }
    });
  });

  const afterRes = await io.exec(["git", "-C", worktree, "rev-parse", "--verify", "--quiet", "refs/stash"]);
  const after = afterRes.code === 0 ? afterRes.stdout.trim() : null;
  if (!after || after === before) return null;
  return after;
}

/**
 * @param {Context} context
 * @param {ProvisionedState} state
 * @param {string} sourceWorktree
 */
async function rollbackProvisioned(context, state, sourceWorktree) {
  if (state.changesMoved) {
    return;
  }
  if (state.createdWorktree && state.worktree) {
    const isRemotePreExistingBranch = state.host !== "local" && !state.createdBranch;
    const rollbackLane =
      isRemotePreExistingBranch && state.lane
        ? { ...state.lane, branch: null }
        : state.lane;
    try {
      await removeLane(
        context,
        {
          lane: rollbackLane,
          worktree: state.worktree,
          branch: isRemotePreExistingBranch ? null : state.branch,
          host: state.host,
        },
        {
          hooks: false,
          keepBranch: isRemotePreExistingBranch ? false : !state.createdBranch,
          checked: true,
        },
      );
    } catch {
    }
  }
  if (state.stashSha && !state.changesMoved) {
    try {
      await stashApply(context.local, sourceWorktree, state.stashSha);
    } catch {
    }
  }
}

/**
 * @param {Context} context
 * @param {Array<{ driver: LaneDriver, session: string }>} active
 * @param {number} limit
 */
async function waitForSlot(context, active, limit) {
  const interval = pollIntervalMs(context);
  while (true) {
    /** @type {Array<{ driver: LaneDriver, session: string }>} */
    const stillAlive = [];
    for (const item of active) {
      if (await item.driver.alive(item.session)) {
        stillAlive.push(item);
      }
    }
    active.length = 0;
    active.push(...stillAlive);
    if (active.length < limit) return;
    await sleep(interval);
  }
}

/**
 * @param {Context} context
 * @param {Array<{ driver: LaneDriver, session: string }>} created
 */
async function waitForAllClosed(context, created) {
  const interval = pollIntervalMs(context);
  let remaining = [...created];
  while (remaining.length > 0) {
    /** @type {Array<{ driver: LaneDriver, session: string }>} */
    const next = [];
    for (const item of remaining) {
      if (await item.driver.alive(item.session)) {
        next.push(item);
      }
    }
    remaining = next;
    if (remaining.length === 0) return;
    await sleep(interval);
  }
}

/**
 * @param {Context} context
 * @param {string | null} explicitMux
 * @returns {Lane["mux"]}
 */
function resolveHeadlessMux(context, explicitMux) {
  if (explicitMux === "rex" || explicitMux === "tuios" || explicitMux === "herdr" || explicitMux === "tmux") {
    return explicitMux;
  }
  if (explicitMux !== null) {
    throw new LaneError("error", `unknown multiplexer "${explicitMux}"; valid multiplexers are rex, tuios, herdr, tmux`);
  }
  try {
    return detectMux(context.env);
  } catch {
    return "rex";
  }
}

/**
 * @param {Context} context
 * @param {{
 *   worktreeDir: string,
 *   branch: string,
 *   base: string,
 *   branchAlreadyExisted: boolean,
 *   targetFullName: string,
 *   effectiveMode: "window" | "session",
 *   handle: string,
 *   options: AddOptions,
 *   config: Config,
 *   fileOpsSource: string,
 *   workingDir: string,
 *   sourceWorktree: string,
 * }} plan
 */
async function printDryRun(context, plan) {
  const {
    worktreeDir,
    branch,
    base,
    branchAlreadyExisted,
    targetFullName,
    effectiveMode,
    handle,
    options,
    config,
    fileOpsSource,
    workingDir,
    sourceWorktree,
  } = plan;

  context.stdout.write(`Worktree: ${worktreeDir}\n`);
  context.stdout.write(`Branch:   ${branch}\n`);
  if (!branchAlreadyExisted && base) {
    context.stdout.write(`Base:     ${base}\n`);
  }
  context.stdout.write(`Target:   ${targetFullName} (${effectiveMode})\n`);
  if (handle !== branch) {
    context.stdout.write(`Handle:   ${handle}\n`);
  }
  if (options.withChanges) {
    const desc = options.includeUntracked
      ? "uncommitted and untracked changes"
      : options.patch
        ? "selected hunks"
        : "uncommitted changes";
    context.stdout.write(`Changes:  move ${desc} from ${sourceWorktree}\n`);
  }

  context.stdout.write("\nFiles to copy or symlink:\n");
  if (options.noFileOps) {
    context.stdout.write("  (disabled)\n");
  } else {
    const ops = await resolveFileOperations(context.local, {
      from: fileOpsSource,
      to: workingDir,
      copy: config.files.copy,
      symlink: config.files.symlink,
    });
    if (ops.length === 0) {
      context.stdout.write("  (none)\n");
    } else {
      for (const op of ops) {
        context.stdout.write(`  ${op.source} -> ${op.destination} (${op.kind})\n`);
      }
    }
  }

  context.stdout.write("\nPost-create hooks:\n");
  if (options.noHooks) {
    context.stdout.write("  (disabled)\n");
  } else if (config.hooks.post_create.length === 0) {
    context.stdout.write("  (none)\n");
  } else {
    for (const hook of config.hooks.post_create) {
      context.stdout.write(`  ${hook}\n`);
    }
  }
}

/** @type {Command} */
export const command = {
  name: "add",
  aliases: [],
  summary: "Create a new worktree and open its multiplexer window or session",
  flags: [
    {
      long: "pr",
      value: "NUMBER|URL",
      summary: "Check out a GitHub pull request by number or URL",
    },
    {
      long: "auto-name",
      short: "A",
      summary: "Generate the branch name from the prompt using an LLM",
    },
    {
      long: "base",
      value: "BASE",
      summary: "Base branch, commit, or tag to branch from",
    },
    {
      long: "name",
      value: "NAME",
      summary: "Explicit handle for worktree directory and multiplexer target",
    },
    {
      long: "target-name",
      value: "TARGET_NAME",
      summary: "Explicit name for the multiplexer target (window or session)",
    },
    {
      long: "parent-session",
      value: "PARENT_SESSION",
      summary: "Parent multiplexer session for window-mode targets",
    },
    ...briefFlags,
    {
      long: "no-hooks",
      short: "H",
      summary: "Skip running post_create hooks",
    },
    {
      long: "no-file-ops",
      short: "F",
      summary: "Skip file copy and symlink operations",
    },
    {
      long: "no-pane-cmds",
      short: "C",
      summary: "Skip executing pane commands (open plain shells)",
    },
    {
      long: "background",
      short: "b",
      summary: "Create the target without focusing it",
    },
    {
      long: "open-if-exists",
      short: "o",
      summary: "Open or reuse the worktree/target if it already exists",
    },
    {
      long: "with-changes",
      short: "w",
      summary: "Move uncommitted changes from the current worktree to the new one",
    },
    {
      long: "patch",
      summary: "Interactively select hunks to move with --with-changes",
    },
    {
      long: "include-untracked",
      short: "u",
      summary: "Also move untracked files with --with-changes",
    },
    {
      long: "agent",
      short: "a",
      value: "AGENT",
      repeat: true,
      summary: "Agent profile or command line (repeatable)",
    },
    {
      long: "count",
      short: "n",
      value: "COUNT",
      summary: "Create N numbered worktrees",
    },
    {
      long: "foreach",
      value: "FOREACH",
      summary: "Variable matrix 'k1:v1,v2;k2:x1,x2' to create one worktree per row",
    },
    {
      long: "branch-template",
      value: "BRANCH_TEMPLATE",
      summary: "Template for branch names in multi-worktree mode",
    },
    {
      long: "max-concurrent",
      value: "MAX_CONCURRENT",
      summary: "Limit concurrently alive sessions when creating multiple lanes",
    },
    {
      long: "remote",
      value: "REMOTE",
      optionalValue: "space",
      summary: "Create the lane on a configured remote host (or 'local')",
    },
    {
      long: "local",
      summary: "Create the lane locally, overriding remote placement",
    },
    {
      long: "layout",
      short: "l",
      value: "LAYOUT",
      summary: "Named pane layout from config.layouts",
    },
    {
      long: "continue",
      short: "c",
      summary: "Resume the agent's most recent conversation in the worktree",
    },
    {
      long: "fork",
      value: "FORK",
      optionalValue: true,
      summary: "Fork the latest or specific (--fork=<id>) conversation into the new worktree",
    },
    {
      long: "wait",
      short: "W",
      summary: "Block until all created lane sessions close",
    },
    {
      long: "mode",
      value: "MODE",
      summary: "Override multiplexer mode ('window' or 'session')",
    },
    {
      long: "session",
      short: "s",
      summary: "Shorthand for --mode session",
    },
    {
      long: "dry-run",
      summary: "Print the planned worktree, files, and hooks without making changes",
    },
    {
      long: "headless",
      summary: "Provision a worktree without opening a multiplexer target",
    },
    {
      long: "json",
      summary: "Emit a single-line JSON HeadlessReceipt on stdout (requires --headless)",
    },
    {
      long: "config",
      value: "CONFIG",
      summary: "Alternate project config file",
    },
    {
      long: "mux",
      value: "MUX",
      summary: "Select multiplexer driver (rex, tuios, herdr, tmux)",
    },
  ],
  positionals: [{ name: "branch", required: false }],
  subcommands: [],
  async run(context, args) {
    const options = parseAndValidateOptions(args);

    const sourceWorktree = await repoRoot(context.local, context.cwd);
    const localMainRoot = await mainWorktreeRoot(context.local, context.cwd);
    const project = await projectOf(context.local, localMainRoot);
    const repoDirName = basename(localMainRoot);

    const rawStdin = await readPipedStdin(/** @type {Context & { stdin?: string }} */ (context));
    const stdinRows = parseStdinRows(rawStdin);
    const hasStdin = stdinRows.length > 0;

    if (hasStdin && options.foreachRaw !== null) {
      throw new LaneError("error", "Cannot use both piped stdin and --foreach");
    }
    if (hasStdin && options.promptEditor) {
      throw new LaneError("error", "Cannot use --prompt-editor when stdin is piped");
    }
    if (hasStdin && options.count !== null) {
      throw new LaneError("error", "Cannot use --count when stdin is piped");
    }
    if (hasStdin && options.agents.length > 0) {
      throw new LaneError("error", "Cannot use --agent when stdin is piped");
    }

    const needAutoNameEditor =
      options.autoName &&
      options.prompt === null &&
      options.promptFile === null &&
      !options.promptEditor;

    if (needAutoNameEditor && hasStdin) {
      throw new LaneError(
        "error",
        "--auto-name requires --prompt or --prompt-file when stdin is piped",
      );
    }

    const briefDoc = await loadBrief({
      text: options.prompt,
      file: options.promptFile,
      editor: options.promptEditor || needAutoNameEditor,
      env: context.env,
    });

    if (options.autoName && briefDoc === null) {
      throw new LaneError("error", "--auto-name requires a prompt (-p, -P, or -e)");
    }

    /** @type {Array<Record<string, string>>} */
    let foreachRows = [];
    let hasFrontmatterForeach = false;
    if (briefDoc?.frontmatter && Object.hasOwn(briefDoc.frontmatter, "foreach")) {
      hasFrontmatterForeach = true;
    }

    if (hasStdin) {
      if (hasFrontmatterForeach) {
        context.stderr.write("Warning: stdin input overrides prompt frontmatter 'foreach'\n");
      }
      foreachRows = stdinRows;
    } else if (options.foreachRaw !== null) {
      if (hasFrontmatterForeach) {
        context.stderr.write("Warning: --foreach overrides prompt frontmatter\n");
      }
      foreachRows = parseForeachMatrix(options.foreachRaw);
    } else if (hasFrontmatterForeach) {
      if (options.agents.length > 0) {
        throw new LaneError("error", "Cannot use --agent with frontmatter 'foreach'");
      }
      if (options.count !== null) {
        throw new LaneError("error", "Cannot use --count with frontmatter 'foreach'");
      }
      foreachRows = foreachFromFrontmatter(briefDoc?.frontmatter?.foreach);
    }

    const initialConfig = await context.config({
      projectFile: options.configFile ?? undefined,
      agent: options.agents[0] ?? undefined,
      layout: options.layout ?? undefined,
    });

    const host = resolvePlacement(initialConfig, {
      remote: options.remote,
      local: options.local,
    });

    const prelimMulti =
      foreachRows.length > 0 || options.count !== null || options.agents.length > 1;
    const willCreateMultiple =
      foreachRows.length > 1 ||
      (options.count !== null && options.count > 1) ||
      options.agents.length > 1;

    if (options.count !== null && options.agents.length > 1) {
      throw new LaneError(
        "error",
        `--count can only be used with zero or one --agent, but ${options.agents.length} were provided`,
      );
    }
    if (options.headless) {
      validateHeadlessRestrictions(options, prelimMulti, host);
    }
    if (host !== "local") {
      validateRemoteRestrictions(options, host);
    }
    if (options.withChanges) {
      validateWithChangesRestrictions(options, prelimMulti);
    }
    if (options.pr !== null && prelimMulti) {
      throw new LaneError("error", "--pr only supports creating a single worktree");
    }
    if (willCreateMultiple) {
      if (options.name !== null) {
        throw new LaneError("error", "--name cannot be used in multi-worktree mode");
      }
      if (options.targetName !== null) {
        throw new LaneError("error", "--target-name cannot be used in multi-worktree mode");
      }
      if (options.parentSession !== null) {
        throw new LaneError("error", "--parent-session cannot be used in multi-worktree mode");
      }
    }

    /** @type {import("../types.mjs").Pr | null} */
    let prRecord = null;
    /** @type {string | null} */
    let prFetchRef = null;
    if (options.pr !== null) {
      const parsedPr = parsePrRef(options.pr);
      prRecord = await prByNumber(context.local, { cwd: localMainRoot, number: parsedPr.number });
      if (!prRecord) {
        throw new LaneError("error", `Pull request #${parsedPr.number} not found`);
      }
      prFetchRef = parsedPr.ref;
    }

    /** @type {string | null} */
    let baseName = options.branch;
    if (prRecord !== null) {
      if (options.branch !== null) {
        baseName = options.branch;
      } else if (prRecord.fork && prRecord.headOwner) {
        baseName = `${prRecord.headOwner}-${prRecord.branch}`;
      } else {
        baseName = prRecord.branch;
      }
    } else if (baseName === null && !options.autoName) {
      throw new LaneError("error", "Branch name is required (or pass --pr or --auto-name)");
    }

    /** @type {{ remote: string, branch: string } | null} */
    let remoteBranchSpec = null;
    if (baseName !== null && prRecord === null) {
      const remotes = await listRemotes(context.local, localMainRoot);
      const parsedRemote = parseRemoteBranchSpec(baseName);
      if (parsedRemote !== null && remotes.includes(parsedRemote.remote)) {
        if (options.headless) {
          throw new LaneError("error", "Remote branch references cannot be used with --headless");
        }
        if (options.withChanges) {
          throw new LaneError("error", "--with-changes cannot be used with a remote branch reference");
        }
        if (!prelimMulti) {
          remoteBranchSpec = parsedRemote;
        }
      }
      if (!prelimMulti) {
        baseName = deriveBranchName(baseName, { remotes });
      }
    }

    if (options.autoName) {
      const firstRow = foreachRows.length > 0 ? foreachRows[0] : null;
      const firstRowAgent =
        firstRow && Object.hasOwn(firstRow, "agent") && firstRow.agent.length > 0
          ? firstRow.agent
          : null;
      /** @type {Record<string, string>} */
      const firstForeachVars = {};
      if (firstRow) {
        for (const key of Object.keys(firstRow).sort(compareAscii)) {
          if (key === "agent" && firstRowAgent !== null) continue;
          firstForeachVars[key] = firstRow[key];
        }
      }
      const initialLaunch = resolveAgent(initialConfig.agents, initialConfig.agent, {
        env: context.env,
      });
      const renderedInitial = briefDoc
        ? renderBrief(briefDoc.body, {
            base_name: "",
            agent: agentLabelForTemplate(firstRowAgent ?? initialConfig.agent),
            num: null,
            index: 1,
            foreach_vars: firstForeachVars,
            ...(firstRow ?? {}),
          })
        : "";
      baseName = await generateBranchName(
        context,
        localMainRoot,
        initialConfig,
        initialLaunch,
        renderedInitial,
      );
    }

    const { isMulti, specs } = generateWorktreeSpecs({
      baseName,
      agents: options.agents,
      count: options.count,
      foreachRows,
      branchTemplate: options.branchTemplate,
    });

    if (specs.length > 1) {
      if (options.dryRun) {
        context.stdout.write(`Dry run for ${specs.length} worktrees:\n`);
      } else {
        context.stdout.write(`Preparing to create ${specs.length} worktrees...\n`);
      }
    }

    /** @type {Array<{ driver: LaneDriver, session: string }>} */
    const createdSessions = [];

    for (let i = 0; i < specs.length; i++) {
      const spec = specs[i];

      if (options.maxConcurrent !== null && createdSessions.length >= options.maxConcurrent) {
        await waitForSlot(context, createdSessions, options.maxConcurrent);
      }

      const config = await context.config({
        projectFile: options.configFile ?? undefined,
        agent: spec.agent ?? undefined,
        layout: options.layout ?? undefined,
      });

      const laneHost = resolvePlacement(config, {
        remote: options.remote,
        local: options.local,
      });

      const renderedBrief =
        briefDoc !== null ? renderBrief(briefDoc.body, spec.templateVars) : null;

      const preForkLaunch = resolveAgent(config.agents, config.agent, {
        resume: options.continueAgent,
        env: context.env,
      });

      if (
        spec.agent !== null &&
        laneHost === "local" &&
        !options.noPaneCmds &&
        !options.dryRun &&
        !options.headless
      ) {
        validateExplicitAgentExecutable(
          spec.agent,
          preForkLaunch,
          context.env,
          context.local.os,
          context.cwd || localMainRoot,
        );
      }

      let laneBranch = spec.branch;
      if (laneBranch === null) {
        if (!options.autoName || renderedBrief === null) {
          throw new LaneError("error", "Branch name could not be determined");
        }
        laneBranch = await generateBranchName(
          context,
          localMainRoot,
          config,
          preForkLaunch,
          renderedBrief,
        );
      }

      if (!(await isValidBranchName(context.local, localMainRoot, laneBranch))) {
        throw new LaneError("error", `Invalid git branch name '${laneBranch}'`);
      }

      let handle = deriveHandle(laneBranch, {
        name: options.name,
        naming: config.worktree_naming,
        prefix: config.worktree_prefix,
      });

      /** @type {import("../types.mjs").Worktree | null} */
      let existingOpenWt = null;
      /** @type {Lane | null} */
      let existingOpenLane = null;
      if (laneHost === "local" && options.openIfExists) {
        const existingWorktrees = await worktreeList(context.local, localMainRoot);
        const candidateWtDir = worktreePath(localMainRoot, handle, {
          worktreeDir: config.worktree_dir,
          home: context.home,
          projectName: repoDirName,
        });
        const wtAtPath = existingWorktrees.find(
          (wt) => !wt.bare && normalizeGitPath(wt.path) === normalizeGitPath(candidateWtDir),
        );
        if (wtAtPath && wtAtPath.branch !== laneBranch) {
          throw new LaneError(
            "error",
            `Worktree at '${wtAtPath.path}' is on branch '${wtAtPath.branch ?? "(detached)"}', not '${laneBranch}'`,
          );
        }
        existingOpenWt =
          wtAtPath ?? existingWorktrees.find((wt) => !wt.bare && wt.branch === laneBranch) ?? null;
        if (existingOpenWt) {
          existingOpenLane = await readLane(context.local, existingOpenWt.path);
          if (existingOpenLane && existingOpenLane.branch && existingOpenLane.branch !== laneBranch) {
            throw new LaneError(
              "error",
              `Lane at '${existingOpenWt.path}' is on branch '${existingOpenLane.branch}', not '${laneBranch}'`,
            );
          }
        }
      }

      const { layout, effectiveMode } = resolveEffectiveLayout(
        config,
        options,
        laneHost,
        existingOpenLane?.mode ?? null,
      );

      if (options.withChanges) {
        await validateWithChangesPreflight(
          context,
          sourceWorktree,
          localMainRoot,
          laneBranch,
          options,
        );
      }

      if (!options.headless && (!options.openIfExists || !existingOpenLane?.session)) {
        validateLayoutAndBrief({
          layout,
          effectiveMode,
          launch: preForkLaunch,
          agents: config.agents,
          agentOpts: { resume: options.continueAgent, env: context.env },
          brief: renderedBrief,
          runCommands: !options.noPaneCmds,
        });
      }

      if (specs.length > 1) {
        if (options.dryRun) {
          context.stdout.write(`\n--- [${i + 1}/${specs.length}] Worktree: ${laneBranch} ---\n`);
        } else {
          context.stdout.write(`\n--- [${i + 1}/${specs.length}] Creating worktree: ${laneBranch} ---\n`);
        }
      }

      const base =
        prRecord !== null
          ? prRecord.base
          : remoteBranchSpec !== null && options.base === null
            ? `${remoteBranchSpec.remote}/${remoteBranchSpec.branch}`
            : await resolveBase(context.local, sourceWorktree, {
                base: options.base,
                configBase: options.withChanges ? null : config.base_branch,
                mainBranch: config.main_branch,
              });

      const relDir = config.location?.relDir ?? "";
      const localFileOpsSource = relDir ? join(localMainRoot, relDir) : localMainRoot;
      const focus = !options.background && !(options.autoName && Boolean(config.auto_name?.background));

      if (options.dryRun) {
        const dryWtDir = worktreePath(localMainRoot, handle, {
          worktreeDir: config.worktree_dir,
          home: context.home,
          projectName: repoDirName,
        });
        const dryWorkingDir = workingDirFor(dryWtDir, config);
        const dryTarget = sessionName(layout.windowPrefix, options.targetName ?? handle);
        const dryBranchExisted = await localBranchExists(context.local, localMainRoot, laneBranch);
        await printDryRun(context, {
          worktreeDir: dryWtDir,
          branch: laneBranch,
          base,
          branchAlreadyExisted: dryBranchExisted,
          targetFullName: dryTarget,
          effectiveMode,
          handle,
          options,
          config,
          fileOpsSource: localFileOpsSource,
          workingDir: dryWorkingDir,
          sourceWorktree,
        });
        continue;
      }

      /** @type {LaneDriver | null} */
      let driver = null;
      /** @type {string | null} */
      let muxHost = null;
      /** @type {Lane["mux"]} */
      let muxId;

      if (options.headless) {
        muxId = resolveHeadlessMux(context, options.mux);
      } else {
        driver = await selectDriver(context, { mux: options.mux, host: laneHost });
        muxId = driver.id;
        muxHost = await context.hostName(laneHost, muxId);
      }

      if (laneHost === "local" && options.openIfExists) {
        const existingWt = existingOpenWt;
        if (existingWt) {
          const existingLane = existingOpenLane;
          if (existingLane?.session && driver && (await driver.alive(existingLane.session))) {
            await writeLane(context.local, existingLane);
            await writePointer(context, existingLane);
            if (focus) {
              await driver.focus(existingLane.session);
            }
            context.stdout.write(
              `✓ Opened existing ${muxId} ${existingLane.mode} for '${laneBranch}'\n`,
            );
            context.stdout.write(`  Worktree: ${existingWt.path}\n`);
            createdSessions.push({ driver, session: existingLane.session });
            continue;
          }

          const reopenLayout = layout;
          const reopenMode = effectiveMode;
          validateLayoutAndBrief({
            layout: reopenLayout,
            effectiveMode: reopenMode,
            launch: preForkLaunch,
            agents: config.agents,
            agentOpts: { resume: options.continueAgent, env: context.env },
            brief: renderedBrief,
            runCommands: !options.noPaneCmds,
          });

          const existingWorkingDir = await resolveWorkingDir(context.local, existingWt.path, config);

          /** @type {{ session: string, worktree?: string, cwd?: string } | null} */
          let reopenForkResult = null;
          let reopenLaunch = preForkLaunch;
          if (options.fork !== null) {
            const forkSession =
              typeof options.fork === "string" && options.fork.length > 0 ? options.fork : null;
            reopenForkResult = await prepareFork(context.local, {
              kind: preForkLaunch.kind ?? config.agent,
              sourceRepo: sourceWorktree,
              worktree: existingWt.path,
              session: forkSession,
              workingDir: existingWorkingDir,
              env: { ...context.env, ...preForkLaunch.env },
            });
            reopenLaunch = resolveAgent(config.agents, config.agent, {
              fork: reopenForkResult,
              env: context.env,
            });
          }

          const epoch = driver ? await driver.epoch(muxHost) : null;
          const openTargetName = options.targetName ?? existingLane?.target ?? handle;
          const reopenParentSession =
            reopenMode === "session" ? null : (options.parentSession ?? existingLane?.parentSession ?? null);
          const started = await startSession(/** @type {LaneDriver} */ (driver), context.local, {
            host: muxHost,
            name: openTargetName,
            cwd: existingWorkingDir,
            worktree: existingWt.path,
            launch: reopenLaunch,
            agents: config.agents,
            agentOpts: {
              resume: options.continueAgent,
              fork: reopenForkResult,
              env: context.env,
            },
            brief: renderedBrief,
            layout: reopenLayout,
            runCommands: !options.noPaneCmds,
            focus,
            project: repoDirName,
            parentSession: reopenParentSession,
            now: context.now,
          });
          /** @type {Lane} */
          const updatedLane = {
            handle: existingLane?.handle ?? handle,
            project,
            host: "local",
            mux: muxId,
            worktree: normalizeGitPath(existingWt.path),
            branch: existingWt.branch ?? laneBranch,
            base: existingLane?.base ?? base,
            agent: config.agent,
            session: started.session,
            launch: started.launch,
            epoch,
            extraWindows: existingLane?.extraWindows ?? [],
            mode: reopenMode,
            target: options.targetName ?? existingLane?.target ?? null,
            parentSession: reopenParentSession,
            headless: false,
            homecoming: null,
            createdAt: existingLane?.createdAt ?? context.now().toISOString(),
          };
          try {
            await writeLane(context.local, updatedLane);
            await writePointer(context, updatedLane);
          } catch (err) {
            await /** @type {LaneDriver} */ (driver).close(started.session).catch(() => {});
            throw err;
          }
          createdSessions.push({ driver: /** @type {LaneDriver} */ (driver), session: started.session });
          context.stdout.write(
            `✓ Successfully opened ${muxId} ${reopenMode} for '${laneBranch}'\n`,
          );
          context.stdout.write(`  Worktree: ${existingWt.path}\n`);
          continue;
        }
      }

      if (specs.length > 1 && laneHost === "local" && !options.openIfExists) {
        const candidateWtDir = worktreePath(localMainRoot, handle, {
          worktreeDir: config.worktree_dir,
          home: context.home,
          projectName: repoDirName,
        });
        const existingWorktrees = await worktreeList(context.local, localMainRoot);
        const matchedWt = existingWorktrees.find(
          (wt) =>
            !wt.bare &&
            normalizeGitPath(wt.path) === normalizeGitPath(candidateWtDir) &&
            wt.branch === laneBranch,
        );
        if (matchedWt) {
          const existingLane = await readLane(context.local, matchedWt.path);
          if (
            existingLane &&
            existingLane.handle === handle &&
            existingLane.branch === laneBranch &&
            existingLane.agent === config.agent
          ) {
            if (options.headless && existingLane.headless) {
              await writePointer(context, existingLane);
              context.stdout.write(`✓ Reused existing headless worktree for '${laneBranch}'\n`);
              continue;
            }
            if (
              !options.headless &&
              existingLane.session &&
              driver &&
              (await driver.alive(existingLane.session))
            ) {
              await writePointer(context, existingLane);
              context.stdout.write(
                `✓ Reused existing ${muxId} ${existingLane.mode} for '${laneBranch}'\n`,
              );
              createdSessions.push({ driver, session: existingLane.session });
              continue;
            }
            if (!options.headless && driver) {
              const { layout: reopenLayout, effectiveMode: reopenMode } = resolveEffectiveLayout(
                config,
                options,
                laneHost,
                existingLane.mode ?? null,
              );
              const existingWorkingDir = await resolveWorkingDir(
                context.local,
                matchedWt.path,
                config,
              );
              const epoch = await driver.epoch(muxHost);
              const reopenParentSession =
                reopenMode === "session" ? null : (options.parentSession ?? existingLane.parentSession ?? null);
              const started = await startSession(driver, context.local, {
                host: muxHost,
                name: options.targetName ?? existingLane.target ?? handle,
                cwd: existingWorkingDir,
                worktree: matchedWt.path,
                launch: preForkLaunch,
                agents: config.agents,
                agentOpts: {
                  resume: options.continueAgent,
                  env: context.env,
                },
                brief: renderedBrief,
                layout: reopenLayout,
                runCommands: !options.noPaneCmds,
                focus,
                project: repoDirName,
                parentSession: reopenParentSession,
                now: context.now,
              });
              /** @type {Lane} */
              const updatedLane = {
                ...existingLane,
                mux: muxId,
                session: started.session,
                launch: started.launch,
                epoch,
                mode: reopenMode,
                parentSession: reopenParentSession,
                headless: false,
              };
              try {
                await writeLane(context.local, updatedLane);
                await writePointer(context, updatedLane);
              } catch (err) {
                await driver.close(started.session).catch(() => {});
                throw err;
              }
              context.stdout.write(
                `✓ Reopened existing ${muxId} ${reopenMode} for '${laneBranch}'\n`,
              );
              createdSessions.push({ driver, session: started.session });
              continue;
            }
          }
        }
      }

      if (specs.length > 1 && laneHost !== "local" && !options.openIfExists && driver) {
        const hostObj = hostFor(config, laneHost);
        if (hostObj) {
          const hostIo = await context.ioFor(laneHost, driver.id);
          const remoteRepo = clonePath(hostObj, project);
          const remoteWtDir = worktreePath(remoteRepo, handle, {
            worktreeDir: null,
            projectName: repoDirName,
          });
          if ((await inspectPath(hostIo, remoteWtDir)) !== "missing") {
            const existingLane = await readLane(hostIo, remoteWtDir);
            if (
              existingLane &&
              existingLane.handle === handle &&
              existingLane.branch === laneBranch &&
              existingLane.agent === config.agent
            ) {
              if (existingLane.session && (await driver.alive(existingLane.session))) {
                await writePointer(context, existingLane);
                context.stdout.write(
                  `✓ Reused existing ${driver.id} ${existingLane.mode} for '${laneBranch}' on '${laneHost}'\n`,
                );
                createdSessions.push({ driver, session: existingLane.session });
                continue;
              }
              const { layout: reopenLayout, effectiveMode: reopenMode } = resolveEffectiveLayout(
                config,
                options,
                laneHost,
                existingLane.mode ?? null,
              );
              const remoteWorkingDir = await resolveWorkingDir(hostIo, remoteWtDir, config);
              const epoch = await driver.epoch(muxHost);
              const reopenParentSession =
                reopenMode === "session" ? null : (options.parentSession ?? existingLane.parentSession ?? null);
              const started = await startSession(driver, hostIo, {
                host: muxHost,
                name: handle,
                cwd: remoteWorkingDir,
                worktree: remoteWtDir,
                launch: preForkLaunch,
                agents: config.agents,
                agentOpts: { env: context.env },
                brief: renderedBrief,
                layout: reopenLayout,
                runCommands: !options.noPaneCmds,
                focus,
                project: repoDirName,
                parentSession: reopenParentSession,
                now: context.now,
              });
              /** @type {Lane} */
              const updatedLane = {
                ...existingLane,
                mux: driver.id,
                session: started.session,
                launch: started.launch,
                epoch,
                mode: reopenMode,
                parentSession: reopenParentSession,
                headless: false,
              };
              try {
                await writeLane(hostIo, updatedLane);
                await writePointer(context, updatedLane);
              } catch (err) {
                await driver.close(started.session).catch(() => {});
                throw err;
              }
              context.stdout.write(
                `✓ Reopened existing ${driver.id} ${reopenMode} for '${laneBranch}' on '${laneHost}'\n`,
              );
              createdSessions.push({ driver, session: started.session });
              continue;
            }
          }
        }
      }

      await assertFree(context, { project, handle, branch: laneBranch });

      if (
        !options.headless &&
        options.name === null &&
        options.targetName === null &&
        driver !== null
      ) {
        const initialTarget = sessionName(layout.windowPrefix, handle);
        const existingTarget = await driver.find(muxHost, initialTarget);
        if (existingTarget !== null) {
          let hasLocalWtForBranch = false;
          if (laneHost === "local") {
            const wts = await worktreeList(context.local, localMainRoot);
            hasLocalWtForBranch = wts.some((wt) => !wt.bare && wt.branch === laneBranch);
          }
          if (!hasLocalWtForBranch) {
            const suffixedHandle = suffixTakenHandle(handle, project);
            const suffixedTarget = sessionName(layout.windowPrefix, suffixedHandle);
            context.stderr.write(
              `lane: ${effectiveMode} '${initialTarget}' exists in another repository, using '${suffixedTarget}'\n`,
            );
            handle = suffixedHandle;
            await assertFree(context, { project, handle, branch: laneBranch });
            const stillTaken = await driver.find(muxHost, suffixedTarget);
            if (stillTaken !== null) {
              throw new LaneError(
                "error",
                `Multiplexer ${effectiveMode} '${suffixedTarget}' already exists`,
              );
            }
          }
        }
      }

      if (laneHost !== "local") {
        const sessionRef = await createRemoteLane(context, {
          host: laneHost,
          muxHost,
          driver: /** @type {LaneDriver} */ (driver),
          config,
          layout,
          effectiveMode,
          project,
          repoDirName,
          localMainRoot,
          localFileOpsSource,
          branch: laneBranch,
          base,
          remoteBranchSpec,
          handle,
          preForkLaunch,
          renderedBrief,
          focus,
          options,
        });
        createdSessions.push({ driver: /** @type {LaneDriver} */ (driver), session: sessionRef });
      } else {
        const sessionRef = await createLocalLane(context, {
          muxId,
          muxHost,
          driver,
          config,
          layout,
          effectiveMode,
          project,
          repoDirName,
          localMainRoot,
          sourceWorktree,
          localFileOpsSource,
          branch: laneBranch,
          base,
          remoteBranchSpec,
          prRecord,
          prFetchRef,
          handle,
          preForkLaunch,
          renderedBrief,
          focus,
          options,
        });
        if (sessionRef !== null && driver !== null) {
          createdSessions.push({ driver, session: sessionRef });
        }
      }
    }

    if (options.wait && createdSessions.length > 0) {
      await waitForAllClosed(context, createdSessions);
    }

    return 0;
  },
};

/**
 * @param {Io} io
 * @param {string} repo
 * @param {string} ref
 * @returns {Promise<string | null>}
 */
async function revParse(io, repo, ref) {
  const res = await io.exec(["git", "-C", repo, "rev-parse", "--verify", "--quiet", ref]);
  return res.code === 0 ? res.stdout.trim() : null;
}

/**
 * @param {Context} context
 * @param {{
 *   muxId: Lane["mux"],
 *   muxHost: string | null,
 *   driver: LaneDriver | null,
 *   config: Config,
 *   layout: SessionLayout,
 *   effectiveMode: "window" | "session",
 *   project: string,
 *   repoDirName: string,
 *   localMainRoot: string,
 *   sourceWorktree: string,
 *   localFileOpsSource: string,
 *   branch: string,
 *   base: string,
 *   remoteBranchSpec: { remote: string, branch: string } | null,
 *   prRecord: import("../types.mjs").Pr | null,
 *   prFetchRef: string | null,
 *   handle: string,
 *   preForkLaunch: AgentLaunch,
 *   renderedBrief: string | null,
 *   focus: boolean,
 *   options: AddOptions,
 * }} params
 * @returns {Promise<string | null>}
 */
async function createLocalLane(context, params) {
  const {
    muxId,
    muxHost,
    driver,
    config,
    layout,
    effectiveMode,
    project,
    repoDirName,
    localMainRoot,
    sourceWorktree,
    localFileOpsSource,
    branch,
    base,
    remoteBranchSpec,
    prRecord,
    prFetchRef,
    handle,
    preForkLaunch,
    renderedBrief,
    focus,
    options,
  } = params;

  const targetWtDir = worktreePath(localMainRoot, handle, {
    worktreeDir: config.worktree_dir,
    home: context.home,
    projectName: repoDirName,
  });

  const existingWts = await worktreeList(context.local, localMainRoot);
  if (existingWts.some((wt) => normalizeGitPath(wt.path) === normalizeGitPath(targetWtDir))) {
    throw new LaneError(
      "error",
      `Worktree already exists at '${targetWtDir}'. Use --open-if-exists to open it.`,
    );
  }
  const branchAlreadyExisted = await localBranchExists(context.local, localMainRoot, branch);
  if (prRecord !== null && branchAlreadyExisted) {
    throw new LaneError(
      "error",
      `Local branch '${branch}' already exists; pass a custom branch name or delete the local branch before checking out PR #${prRecord.number}`,
    );
  }

  const pathState = await inspectPath(context.local, targetWtDir);
  if (pathState === "file") {
    throw new LaneError("error", `Target worktree path '${targetWtDir}' exists and is a file`);
  }
  if (pathState === "empty" || pathState === "nonempty") {
    const dotGitState = await inspectPath(context.local, `${targetWtDir}/.git`);
    if (dotGitState !== "missing") {
      throw new LaneError(
        "error",
        `Directory '${targetWtDir}' already contains a git repository or worktree`,
      );
    }
    await rm(targetWtDir, { recursive: true, force: true });
  }

  // Fetch PR target branch refresh first, then PR head so FETCH_HEAD points to the PR head
  /** @type {string | null} */
  let startRef = base;
  let trackUpstream = false;
  /** @type {string | null} */
  let prUpstreamRef = null;
  if (prRecord !== null && prFetchRef !== null) {
    try {
      await fetchRemote(context.local, localMainRoot, "origin", {
        refspec: `${prRecord.base}:refs/remotes/origin/${prRecord.base}`,
      });
    } catch {
      context.stderr.write(
        `warning: could not refresh base branch '${prRecord.base}' from 'origin'; using the existing local ref\n`,
      );
    }
    const originBranchRef = `refs/remotes/origin/${prRecord.branch}`;
    let fetchedViaPrRef = false;
    try {
      await fetchRemote(context.local, localMainRoot, "origin", { refspec: prFetchRef });
      fetchedViaPrRef = true;
    } catch (err) {
      if (prRecord.fork) {
        throw err;
      }
      await fetchRemote(context.local, localMainRoot, "origin", {
        refspec: `refs/heads/${prRecord.branch}:${originBranchRef}`,
      });
    }

    if (fetchedViaPrRef) {
      const shaRes = await context.local.exec(["git", "-C", localMainRoot, "rev-parse", "FETCH_HEAD"]);
      startRef = shaRes.code === 0 && shaRes.stdout.trim() ? shaRes.stdout.trim() : "FETCH_HEAD";
      if (!prRecord.fork) {
        try {
          await fetchRemote(context.local, localMainRoot, "origin", {
            refspec: `refs/heads/${prRecord.branch}:${originBranchRef}`,
          });
        } catch {
        }
      }
    } else {
      startRef = originBranchRef;
    }

    if (!prRecord.fork && (await branchExists(context.local, localMainRoot, originBranchRef))) {
      prUpstreamRef = `origin/${prRecord.branch}`;
    }
  } else if (remoteBranchSpec !== null) {
    const remoteTrackingRef = `refs/remotes/${remoteBranchSpec.remote}/${remoteBranchSpec.branch}`;
    if (!(await branchExists(context.local, localMainRoot, remoteTrackingRef))) {
      await fetchRemote(context.local, localMainRoot, remoteBranchSpec.remote, {
        refspec: `refs/heads/${remoteBranchSpec.branch}:${remoteTrackingRef}`,
      });
    }
    if (branchAlreadyExisted) {
      const localSha = await revParse(context.local, localMainRoot, `refs/heads/${branch}`);
      const remoteSha = await revParse(context.local, localMainRoot, remoteTrackingRef);
      if (localSha && remoteSha && localSha !== remoteSha) {
        throw new LaneError(
          "error",
          `Local branch '${branch}' already exists and points to a different commit than '${remoteBranchSpec.remote}/${remoteBranchSpec.branch}'. Delete or rename the local branch first.`,
        );
      }
    } else {
      startRef = `${remoteBranchSpec.remote}/${remoteBranchSpec.branch}`;
      trackUpstream = true;
    }
  }

  /** @type {ProvisionedState} */
  const state = {
    createdWorktree: false,
    createdBranch: false,
    changesMoved: false,
    stashSha: null,
    worktree: targetWtDir,
    branch,
    host: "local",
    lane: null,
  };

  try {
    if (options.withChanges) {
      const msg = `lane add --with-changes ${branch}`;
      const sha = options.patch
        ? await stashPushPatch(context.local, sourceWorktree, msg, context.env)
        : await stashPush(context.local, sourceWorktree, {
            includeUntracked: options.includeUntracked,
            message: msg,
          });
      if (!sha) {
        throw new LaneError("error", "No changes were stashed");
      }
      state.stashSha = sha;
      context.stderr.write(`Transfer backup kept in git stash: ${sha}\n`);
    }

    const createBranch = !branchAlreadyExisted;
    await worktreeAdd(context.local, localMainRoot, {
      path: targetWtDir,
      branch,
      base: createBranch ? startRef : null,
      createBranch,
      trackUpstream,
    });
    state.createdWorktree = true;
    state.createdBranch = createBranch;

    if (createBranch && prUpstreamRef !== null) {
      await context.local.exec([
        "git",
        "-C",
        localMainRoot,
        "branch",
        `--set-upstream-to=${prUpstreamRef}`,
        branch,
      ]);
    }

    const workingDir = await resolveWorkingDir(context.local, targetWtDir, config);

    if (!options.noFileOps) {
      if (normalizeGitPath(localFileOpsSource) !== normalizeGitPath(localMainRoot)) {
        await symlinkClaudeLocalMd(context.local, { from: localMainRoot, to: workingDir });
      }
      await syncFiles(context.local, {
        from: localFileOpsSource,
        to: workingDir,
        copy: config.files.copy,
        symlink: config.files.symlink,
      });
    }

    if (options.withChanges && state.stashSha) {
      await stashApply(context.local, targetWtDir, state.stashSha);
      state.changesMoved = true;
    }

    let hooksRun = 0;
    if (!options.noHooks && config.hooks.post_create.length > 0) {
      const hookIo =
        options.headless && options.json
          ? {
              ...context.local,
              /**
               * @param {string[]} argv
               * @param {Parameters<Io["exec"]>[1]} [execOpts]
               */
              async exec(argv, execOpts) {
                const res = await context.local.exec(argv, execOpts);
                if (res.code === 0) {
                  if (res.stdout) context.stderr.write(res.stdout);
                  if (res.stderr) context.stderr.write(res.stderr);
                }
                return res;
              },
            }
          : context.local;
      await runHooks(hookIo, {
        hooks: config.hooks.post_create,
        vars: {
          kind: "post_create",
          handle,
          worktreePath: targetWtDir,
          projectRoot: localMainRoot,
          configDir: workingDir,
        },
        cwd: workingDir,
        shell: config.hooks.shell,
        remote: false,
      });
      hooksRun = config.hooks.post_create.length;
    }

    if (options.headless) {
      /** @type {Lane} */
      const headlessLane = {
        handle,
        project,
        host: "local",
        mux: muxId,
        worktree: normalizeGitPath(targetWtDir),
        branch,
        base,
        agent: config.agent,
        session: null,
        launch: null,
        epoch: null,
        extraWindows: [],
        mode: config.layout.mode,
        target: null,
        parentSession: null,
        headless: true,
        homecoming: null,
        createdAt: context.now().toISOString(),
      };
      state.lane = headlessLane;
      await writeLane(context.local, headlessLane);
      await writePointer(context, headlessLane);

      if (options.json) {
        const receipt = {
          schema_version: 1,
          handle,
          branch,
          worktree_path: normalizeGitPath(targetWtDir),
          working_directory: normalizeGitPath(workingDir),
          base_branch: base ?? null,
          post_create_hooks_run: hooksRun,
        };
        context.stdout.write(`${JSON.stringify(receipt)}\n`);
      } else {
        context.stdout.write(`✓ Successfully provisioned headless worktree for '${branch}'\n`);
        context.stdout.write(`  Worktree: ${normalizeGitPath(targetWtDir)}\n`);
        context.stdout.write(`  Working directory: ${normalizeGitPath(workingDir)}\n`);
      }
      return null;
    }

    const trustWarnings = await preapprove(context.local, {
      kind: preForkLaunch.kind,
      repo: localMainRoot,
      worktree: targetWtDir,
      workingDir,
      env: { ...context.env, ...preForkLaunch.env },
    });
    for (const warning of trustWarnings) {
      context.stderr.write(`${warning}\n`);
    }

    /** @type {{ session: string, worktree?: string, cwd?: string } | null} */
    let forkResult = null;
    let effectiveLaunch = preForkLaunch;
    if (options.fork !== null) {
      const forkSession = typeof options.fork === "string" && options.fork.length > 0 ? options.fork : null;
      forkResult = await prepareFork(context.local, {
        kind: preForkLaunch.kind ?? config.agent,
        sourceRepo: sourceWorktree,
        worktree: targetWtDir,
        session: forkSession,
        workingDir,
        env: { ...context.env, ...preForkLaunch.env },
      });
      effectiveLaunch = resolveAgent(config.agents, config.agent, {
        fork: forkResult,
        env: context.env,
      });
    }

    const activeDriver = /** @type {LaneDriver} */ (driver);
    const epoch = await activeDriver.epoch(muxHost);
    const openName = options.targetName ?? handle;
    const started = await startSession(activeDriver, context.local, {
      host: muxHost,
      name: openName,
      cwd: workingDir,
      worktree: targetWtDir,
      launch: effectiveLaunch,
      agents: config.agents,
      agentOpts: {
        resume: options.continueAgent,
        fork: forkResult,
        env: context.env,
      },
      brief: renderedBrief,
      layout,
      runCommands: !options.noPaneCmds,
      focus,
      project: repoDirName,
      parentSession: effectiveMode === "session" ? null : options.parentSession,
      now: context.now,
    });

    /** @type {Lane} */
    const lane = {
      handle,
      project,
      host: "local",
      mux: muxId,
      worktree: normalizeGitPath(targetWtDir),
      branch,
      base,
      agent: config.agent,
      session: started.session,
      launch: started.launch,
      epoch,
      extraWindows: [],
      mode: effectiveMode,
      target: options.targetName,
      parentSession: options.parentSession,
      headless: false,
      homecoming: null,
      createdAt: context.now().toISOString(),
    };
    state.lane = lane;
    await writeLane(context.local, lane);
    await writePointer(context, lane);

    if (hooksRun > 0) {
      context.stdout.write("✓ Setup complete\n");
    }
    context.stdout.write(
      `✓ Successfully created worktree and ${muxId} ${effectiveMode} for '${branch}'\n`,
    );
    if (base) {
      context.stdout.write(`  Base: ${base}\n`);
    }
    context.stdout.write(`  Worktree: ${normalizeGitPath(targetWtDir)}\n`);
    context.stdout.write(`  Handle: ${handle}\n`);

    if (options.withChanges) {
      context.stdout.write(`✓ Moved uncommitted changes from ${sourceWorktree}\n`);
      const afterClean = await isClean(context.local, sourceWorktree);
      const sourceClean =
        afterClean.staged.length === 0 &&
        afterClean.unstaged.length === 0 &&
        afterClean.untracked.length === 0;
      if (sourceClean) {
        context.stdout.write("  Original worktree is now clean\n");
      } else {
        context.stdout.write("  Changes that were not moved remain in the original worktree\n");
      }
    }

    return started.session;
  } catch (err) {
    await rollbackProvisioned(context, state, sourceWorktree);
    throw err;
  }
}

/**
 * @param {Context} context
 * @param {{
 *   host: string,
 *   muxHost: string | null,
 *   driver: LaneDriver,
 *   config: Config,
 *   layout: SessionLayout,
 *   effectiveMode: "window" | "session",
 *   project: string,
 *   repoDirName: string,
 *   localMainRoot: string,
 *   localFileOpsSource: string,
 *   branch: string,
 *   base: string,
 *   remoteBranchSpec: { remote: string, branch: string } | null,
 *   handle: string,
 *   preForkLaunch: AgentLaunch,
 *   renderedBrief: string | null,
 *   focus: boolean,
 *   options: AddOptions,
 * }} params
 * @returns {Promise<string>}
 */
async function createRemoteLane(context, params) {
  const {
    host,
    muxHost,
    driver,
    config,
    layout,
    effectiveMode,
    project,
    repoDirName,
    localMainRoot,
    localFileOpsSource,
    branch,
    base,
    remoteBranchSpec,
    handle,
    preForkLaunch,
    renderedBrief,
    focus,
    options,
  } = params;

  await ensurePushed(context.local, localMainRoot, base);

  const hostObj = hostFor(config, host);
  if (!hostObj) {
    throw new LaneError("error", `Host '${host}' is not configured`);
  }

  const hostIo = await context.ioFor(host, driver.id);
  const remoteRepo = clonePath(hostObj, project);
  const originUrl = await remoteUrl(context.local, localMainRoot, "origin");

  await cloneIfMissing(hostIo, {
    path: remoteRepo,
    project,
    url: originUrl ?? undefined,
  });

  const remoteWtDir = worktreePath(remoteRepo, handle, {
    worktreeDir: null,
    projectName: repoDirName,
  });

  const prepRes = await hostIo.exec([
    "node",
    "-e",
    REMOTE_PREPARE_SCRIPT,
    "--",
    JSON.stringify({
      repo: remoteRepo,
      wtDir: remoteWtDir,
      branch,
      base,
      remoteBranchSpec,
    }),
  ]);
  if (prepRes.code !== 0) {
    throw new LaneError(
      "error",
      `Failed to prepare remote repository '${remoteRepo}' on '${host}': ${prepRes.stderr.trim() || prepRes.stdout.trim() || `exit ${prepRes.code}`}`,
    );
  }
  let prep;
  try {
    prep = JSON.parse(prepRes.stdout);
  } catch {
    throw new LaneError("error", `Failed to parse remote repository probe for '${remoteRepo}' on '${host}'`);
  }
  if (prep.spawnError) {
    throw new LaneError("error", `failed to run "git": ${prep.spawnError}`);
  }
  if (prep.fetchError) {
    throw new LaneError("error", prep.fetchError);
  }
  if (prep.inspectError) {
    throw new LaneError("error", `inspect '${remoteWtDir}': ${prep.inspectError}`);
  }
  if (prep.wtState !== "missing") {
    throw new LaneError(
      "error",
      `Worktree path '${remoteWtDir}' already exists on '${host}'; run \`lane remote gc ${host}\` to clean up leftover trees`,
    );
  }

  const remoteBranchExisted = Boolean(prep.branchExisted);
  let remoteStartRef = base;
  let trackUpstream = false;
  if (remoteBranchSpec !== null) {
    if (remoteBranchExisted) {
      if (prep.localSha && prep.remoteSha && prep.localSha !== prep.remoteSha) {
        throw new LaneError(
          "error",
          `Local branch '${branch}' already exists on '${host}' and points to a different commit than '${remoteBranchSpec.remote}/${remoteBranchSpec.branch}'`,
        );
      }
    } else {
      remoteStartRef = `${remoteBranchSpec.remote}/${remoteBranchSpec.branch}`;
      trackUpstream = true;
    }
  } else if (!remoteBranchExisted) {
    if (prep.originBaseExists) {
      remoteStartRef = `refs/remotes/origin/${base}`;
    } else if (prep.baseExists) {
      remoteStartRef = base;
    }
  }

  /** @type {ProvisionedState} */
  const state = {
    createdWorktree: false,
    createdBranch: false,
    changesMoved: false,
    stashSha: null,
    worktree: remoteWtDir,
    branch,
    host,
    lane: null,
  };

  try {
    const createBranch = !remoteBranchExisted;
    await worktreeAdd(hostIo, remoteRepo, {
      path: remoteWtDir,
      branch,
      base: createBranch ? remoteStartRef : null,
      createBranch,
      trackUpstream,
    });
    state.createdWorktree = true;
    state.createdBranch = createBranch;

    const remoteWorkingDir = await resolveWorkingDir(hostIo, remoteWtDir, config);

    if (!options.noFileOps) {
      await sendFiles(context.local, hostIo, {
        from: localFileOpsSource,
        to: remoteWorkingDir,
        seedDir: `${remoteRepo}/.lane-seeds`,
        copy: config.remote_files.copy,
        symlink: config.remote_files.symlink,
        onSkip({ setting, path: skippedPath, size, limit }) {
          context.stderr.write(
            `lane: skipped ${setting} '${skippedPath}' (${size} bytes exceeds ${limit} byte transfer limit)\n`,
          );
        },
      });
    }

    if (!options.noHooks && config.hooks.post_create.length > 0) {
      await runHooks(hostIo, {
        hooks: config.hooks.post_create,
        vars: {
          kind: "post_create",
          handle,
          worktreePath: remoteWtDir,
          projectRoot: remoteRepo,
          configDir: remoteWorkingDir,
        },
        cwd: remoteWorkingDir,
        shell: config.hooks.shell,
        remote: true,
      });
    }

    const trustWarnings = await preapprove(hostIo, {
      kind: preForkLaunch.kind,
      repo: remoteRepo,
      worktree: remoteWtDir,
      workingDir: remoteWorkingDir,
      env: preForkLaunch.env,
    });
    for (const warning of trustWarnings) {
      context.stderr.write(`${warning}\n`);
    }

    const epoch = await driver.epoch(muxHost);
    const started = await startSession(driver, hostIo, {
      host: muxHost,
      name: handle,
      cwd: remoteWorkingDir,
      worktree: remoteWtDir,
      launch: preForkLaunch,
      agents: config.agents,
      agentOpts: { env: context.env },
      brief: renderedBrief,
      layout,
      runCommands: !options.noPaneCmds,
      focus,
      project: repoDirName,
      parentSession: effectiveMode === "session" ? null : options.parentSession,
      now: context.now,
    });

    /** @type {Lane} */
    const lane = {
      handle,
      project,
      host,
      mux: driver.id,
      worktree: normalizeGitPath(remoteWtDir),
      branch,
      base,
      agent: config.agent,
      session: started.session,
      launch: started.launch,
      epoch,
      extraWindows: [],
      mode: effectiveMode,
      target: null,
      parentSession: options.parentSession,
      headless: false,
      homecoming: null,
      createdAt: context.now().toISOString(),
    };
    state.lane = lane;
    await writeLane(hostIo, lane);
    await writePointer(context, lane);

    context.stdout.write(
      `✓ Successfully created remote workspace and ${driver.id} ${effectiveMode} for '${branch}' on '${host}'\n`,
    );
    if (base) {
      context.stdout.write(`  Base: ${base}\n`);
    }
    context.stdout.write(`  Worktree: ${host}:${normalizeGitPath(remoteWtDir)}\n`);

    return started.session;
  } catch (err) {
    await rollbackProvisioned(context, state, localMainRoot);
    throw err;
  }
}
