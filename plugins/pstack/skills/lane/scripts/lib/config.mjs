import { readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { LaneError } from "./errors.mjs";
import { parseYaml } from "./yaml.mjs";

/**
 * @typedef {import("./types.mjs").AgentEntry} AgentEntry
 * @typedef {import("./types.mjs").Config} Config
 * @typedef {import("./types.mjs").FileLists} FileLists
 * @typedef {import("./types.mjs").Hooks} Hooks
 * @typedef {import("./types.mjs").Host} Host
 * @typedef {import("./types.mjs").Io} Io
 * @typedef {import("./types.mjs").PaneSpec} PaneSpec
 * @typedef {import("./types.mjs").SessionLayout} SessionLayout
 */

const PROJECT_CONFIG_NAMES = [".lane.yaml", ".lane.yml"];
const USER_CONFIG_NAMES = ["config.yaml", "config.yml"];
const NODE_LOCKFILES = ["pnpm-lock.yaml", "package-lock.json", "yarn.lock"];
const GLOBAL_PLACEHOLDER = "<global>";
const CLEANUP_NODE_MODULES_PLACEHOLDER = "<cleanup-node-modules>";
const PROJECT_PLACEHOLDER = "{project}";
const DEFAULT_CLEANUP_MIN_AGE_SECS = 86400;
const DEFAULT_AGENT = "claude";
const DEFAULT_WINDOW_PREFIX = "wr-";
const NERDFONT_WINDOW_PREFIX = "\u{f418} ";
const DEFAULT_STATUS_ICONS = Object.freeze({
  working: "🤖",
  waiting: "💬",
  done: "✅",
});

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HOST_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const DURATION_RE = /^(\d+)\s*([A-Za-z]*)$/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

const ALLOWED_HOST_KEYS = new Set(["os", "projects", "rex", "tuios", "herdr"]);
const ALLOWED_CLEANUP_KEYS = new Set(["min_age"]);
const ALLOWED_GITHUB_KEYS = new Set(["author", "reviewer"]);
const ALLOWED_PARITY_KEYS = new Set(["repo"]);

const MERGE_STRATEGIES = ["merge", "rebase", "squash"];
const WORKTREE_NAMINGS = ["full", "basename"];
const MUX_MODES = ["window", "session"];
const WINDOW_PLACEMENTS = ["after_current", "rightmost"];
const SESSION_GROUPINGS = ["none", "source_tab"];
const SPLIT_DIRECTIONS = ["horizontal", "vertical"];
const HOST_OSES = ["macos", "linux", "windows"];

const NODE_MODULES_CLEANUP_SCRIPT = `#!/bin/bash
set -euo pipefail

# Create a temporary directory that will be cleaned up on script exit (success or error)
TRASH_DIR=$(mktemp -d)
trap 'rm -rf "$TRASH_DIR"' EXIT

# Find and move all node_modules directories
# -prune prevents descending into node_modules directories
find . -name "node_modules" -type d -prune -print0 | while IFS= read -r -d '' dir; do
  # Generate unique name from path: './frontend/node_modules' -> 'frontend_node_modules'
  unique_name=$(printf '%s\\n' "\${dir#./}" | tr '/' '_')

  if ! mv -- "$dir" "$TRASH_DIR/$unique_name"; then
    echo "Warning: Failed to move '$dir'. Check permissions." >&2
  fi
done

# Detach the final slow deletion from the script's execution
if [ -n "$(ls -A "$TRASH_DIR")" ]; then
  # Disown the trap and start a new background process for deletion
  trap - EXIT
  nohup rm -rf "$TRASH_DIR" >/dev/null 2>&1 &
fi
`;

/**
 * Example `.lane.yaml` project configuration template for `lane init` and `lane config reference`.
 */
export const EXAMPLE_PROJECT_CONFIG = `# lane project configuration (.lane.yaml)
# For user-wide settings (agents, hosts, github, parity), edit ~/.config/lane/config.yaml.
# All options below are commented out; uncomment to override defaults.

#-------------------------------------------------------------------------------
# Git
#-------------------------------------------------------------------------------

# Primary branch to merge into.
# Default: auto-detected from remote HEAD, falling back to main/master.
# main_branch: main

# Default base branch or commit when creating new lanes.
# Use "auto" to branch from main_branch or the detected default branch.
# base_branch: auto

# Default merge strategy for \`lane merge\`.
# Options: merge, rebase, squash
# merge_strategy: rebase

# Keep the worktree, session, and branch after \`lane merge\` by default.
# merge_keep: false

# Confirm before deleting a branch with unmerged commits.
# Default: true
# confirm_unmerged_removal: true

#-------------------------------------------------------------------------------
# Naming & Paths
#-------------------------------------------------------------------------------

# Directory where worktrees are created.
# Relative paths resolve against the main worktree root.
# Supports leading \`~\` and \`{project}\` (the repository project name).
# worktree_dir: ~/.lane/{project}

# Strategy for deriving names from branch names.
# Options: full (default), basename (segment after last '/')
# worktree_naming: basename

# Prefix added to worktree directory names.
# worktree_prefix: ""

# Prefix for multiplexer window and session names. Supports \`{project}\`.
# Default: "wr-" (or a Nerd Font git icon when nerdfont is enabled)
# window_prefix: "{project} "

#-------------------------------------------------------------------------------
# Multiplexer & Layout
#-------------------------------------------------------------------------------

# Multiplexer mode: session (default) or window.
# mode: session

# How lanes group into sessions: none (default) or source_tab.
# session_grouping: source_tab

# Session to return to when a managed session closes (session mode only).
# default_session: main

# Window placement in window mode: after_current (default) or rightmost.
# window_placement: rightmost

# Single-window pane layout (mutually exclusive with \`windows\`).
# panes:
#   - command: <agent>
#     focus: true
#   - command: clear
#     split: horizontal

# Multi-window layout for session mode (mutually exclusive with \`panes\`).
# windows:
#   - name: editor
#     panes:
#       - command: <agent>
#         focus: true
#       - split: horizontal
#         percentage: 30
#   - name: tests
#     panes:
#       - command: npm test -- --watch

# Named pane layouts selectable with \`-l/--layout\`.
# layouts:
#   review:
#     panes:
#       - command: <agent>
#         focus: true
#       - command: git diff
#         split: vertical

# Write prompt files without injecting prompts into agent commands.
# prompt_file_only: false

# Enable or disable Nerd Font icons (auto-detected from PUA glyphs if unset).
# nerdfont: false

# Custom status icons for agent state display.
# status_icons:
#   working: "🤖"
#   waiting: "💬"
#   done: "✅"

#-------------------------------------------------------------------------------
# Agent & Auto-naming
#-------------------------------------------------------------------------------

# Agent selector name for \`<agent>\` in pane commands.
# Default: "claude"
# agent: claude

# Branch auto-naming options (\`auto_name.command\` is user-config only).
# auto_name:
#   model: "gpt-4o-mini"
#   system_prompt: "Generate a short kebab-case git branch name."
#   background: false

#-------------------------------------------------------------------------------
# Hooks
#-------------------------------------------------------------------------------

# Executable and arguments used to run lifecycle hooks (hook command appended last).
# hook_shell: ["bash", "-c"]

# Commands run after creating a worktree. Use "<global>" to splice user hooks.
# post_create:
#   - "<global>"
#   - npm ci

# Commands run before merging. Use "<global>" to splice user hooks.
# pre_merge:
#   - "<global>"
#   - npm test

# Commands run before removing a worktree.
# Defaults to fast background node_modules removal when a Node lockfile is present.
# Set \`pre_remove: []\` to disable, or include "<cleanup-node-modules>" alongside custom hooks.
# pre_remove:
#   - "<global>"
#   - "<cleanup-node-modules>"

#-------------------------------------------------------------------------------
# Files
#-------------------------------------------------------------------------------

# Local worktree file operations. Use "<global>" to splice user entries.
# files:
#   copy:
#     - .env.local
#   symlink:
#     - "<global>"

# Supplemental file uploads for remote lanes.
# remote_files:
#   copy:
#     - CLAUDE.local.md
#   symlink: []

#-------------------------------------------------------------------------------
# Remote & Cleanup
#-------------------------------------------------------------------------------

# Default execution host: "local" or a host name from user \`hosts:\`.
# placement: local

# Minimum age before \`lane worktrees --prune\` removes idle worktrees (seconds or s/m/h/d).
# Default: 1d (86400s)
# cleanup:
#   min_age: 1d
`;

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * @param {Record<string, unknown>} target
 * @param {string} key
 * @param {unknown} value
 */
function defineOwn(target, key, value) {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

/**
 * @param {string} filePath
 * @param {string} key
 * @param {string} reason
 * @returns {LaneError}
 */
function invalidKey(filePath, key, reason) {
  return new LaneError("error", `${filePath}: invalid "${key}": ${reason}`);
}

/**
 * @param {string} targetPath
 * @returns {Promise<string>}
 */
async function canonOrSelf(targetPath) {
  try {
    return await realpath(targetPath);
  } catch {
    return resolve(targetPath);
  }
}

/**
 * @param {string} candidatePath
 * @returns {Promise<boolean>}
 */
async function pathExistsOnDisk(candidatePath) {
  try {
    await stat(candidatePath);
    return true;
  } catch {
    return false;
  }
}

function joinRawPath(base, rel) {
  if (isAbsolute(rel)) return rel;
  const trimmedBase = base.endsWith("/") || base.endsWith("\\") ? base : `${base}${sep}`;
  return `${trimmedBase}${rel}`;
}

/**
 * @param {string} child
 * @param {string} parent
 * @returns {boolean}
 */
function isInside(child, parent) {
  const rel = relative(parent, child);
  if (rel === "") return true;
  if (isAbsolute(rel)) return false;
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !rel.startsWith("../") && !rel.startsWith("..\\");
}

/**
 * @param {string} worktreeRoot
 * @param {string} dir
 * @returns {string}
 */
function toRelDir(worktreeRoot, dir) {
  const rel = relative(worktreeRoot, dir);
  if (!rel || rel === ".") return "";
  return rel.split(sep).join("/");
}

/**
 * @param {Io} local
 * @param {string} filePath
 * @param {{ regularFileOnly?: boolean }} [opts]
 * @returns {Promise<boolean>}
 */
async function pathExistsForDefaults(local, filePath, { regularFileOnly = false } = {}) {
  try {
    const info = await stat(filePath);
    return regularFileOnly ? info.isFile() : true;
  } catch (err) {
    if (err && typeof err === "object" && "code" in err && err.code === "ENOENT") {
      try {
        return (await local.read(filePath)) !== null;
      } catch {
        return false;
      }
    }
    return false;
  }
}

/**
 * @param {string} directory
 * @param {boolean} bare
 * @returns {string | null}
 */
function configProjectName(directory, bare) {
  const cleaned = directory.replace(/[\\/]+$/, "");
  if (!cleaned) return null;
  const name = basename(cleaned);
  if (!name) return null;
  if (bare && name.startsWith(".")) {
    const parent = dirname(cleaned);
    const parentCleaned = parent.replace(/[\\/]+$/, "");
    if (!parentCleaned || parent === cleaned) return null;
    const parentName = basename(parentCleaned);
    return parentName || null;
  }
  if (bare) {
    return name.endsWith(".git") ? name.slice(0, -4) : name;
  }
  return name;
}

/**
 * @param {Io} local
 * @param {string} cwd
 * @returns {Promise<{ mainRoot: string, isBare: boolean } | null>}
 */
async function readMainWorktreeInfo(local, cwd) {
  let res;
  try {
    res = await local.exec(["git", "worktree", "list", "--porcelain"], { cwd });
  } catch {
    return null;
  }
  if (res.code !== 0) return null;

  const trimmed = res.stdout.replace(/\r\n/g, "\n").trim();
  if (!trimmed) return null;

  const blocks = trimmed.split("\n\n");
  const firstBlock = blocks[0];
  let firstPath = null;
  let firstBare = false;
  for (const line of firstBlock.split("\n")) {
    if (line.startsWith("worktree ")) {
      firstPath = line.slice("worktree ".length);
    } else if (line.trim() === "bare") {
      firstBare = true;
    }
  }
  if (firstBare && firstPath) {
    return { mainRoot: await canonOrSelf(firstPath), isBare: true };
  }

  /** @type {string[]} */
  const worktrees = [];
  for (const block of blocks) {
    for (const line of block.split("\n")) {
      if (line.startsWith("worktree ")) {
        worktrees.push(line.slice("worktree ".length));
        break;
      }
    }
  }
  if (worktrees.length === 0) return null;

  for (const candidate of worktrees) {
    if (await pathExistsOnDisk(candidate)) {
      return { mainRoot: await canonOrSelf(candidate), isBare: false };
    }
  }
  return { mainRoot: await canonOrSelf(worktrees[0]), isBare: false };
}

/**
 * @param {Io} local
 * @param {string} cwd
 * @returns {Promise<{ gitDir: string, gitCommonDir: string } | null>}
 */
async function readGitDirs(local, cwd) {
  let res;
  try {
    res = await local.exec(["git", "rev-parse", "--git-dir", "--git-common-dir"], { cwd });
  } catch {
    return null;
  }
  if (res.code !== 0) return null;

  const lines = res.stdout
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length < 2) return null;

  const gitDir = await canonOrSelf(resolve(cwd, lines[0]));
  const gitCommonDir = await canonOrSelf(resolve(cwd, lines[1]));
  return { gitDir, gitCommonDir };
}

/**
 * @param {Io} local
 * @param {string} cwd
 * @returns {Promise<{
 *   worktreeRoot: string | null,
 *   mainRoot: string | null,
 *   projectName: string | null,
 *   linked: boolean,
 *   canonCwd: string,
 * }>}
 */
async function discoverGitInfo(local, cwd) {
  const canonCwd = await canonOrSelf(cwd);
  let worktreeRoot = null;

  try {
    const res = await local.exec(["git", "rev-parse", "--show-toplevel"], { cwd });
    const rawTop = res.stdout.trim();
    if (res.code === 0 && rawTop.length > 0) {
      worktreeRoot = await canonOrSelf(resolve(cwd, rawTop));
    }
  } catch {
    worktreeRoot = null;
  }

  const probeDir = worktreeRoot ?? cwd;
  const gitDirs = await readGitDirs(local, probeDir);
  const linked = gitDirs !== null && gitDirs.gitDir !== gitDirs.gitCommonDir;

  let mainInfo = null;
  if (worktreeRoot !== null || gitDirs !== null) {
    mainInfo = await readMainWorktreeInfo(local, probeDir);
  }

  const mainRoot = mainInfo ? mainInfo.mainRoot : worktreeRoot;
  let projectName = null;
  if (mainInfo) {
    const nameDir = mainInfo.isBare && gitDirs ? gitDirs.gitCommonDir : mainInfo.mainRoot;
    projectName = configProjectName(nameDir, mainInfo.isBare);
  } else if (worktreeRoot !== null) {
    projectName = configProjectName(worktreeRoot, false);
  }

  return { worktreeRoot, mainRoot, projectName, linked, canonCwd };
}

/**
 * @param {Io} local
 * @param {{ worktreeRoot: string | null, mainRoot: string | null, linked: boolean, canonCwd: string }} gitInfo
 * @returns {Promise<{ location: { file: string, dir: string, relDir: string }, text: string } | null>}
 */
async function discoverProjectConfigWithInfo(local, gitInfo) {
  const { worktreeRoot, mainRoot, linked, canonCwd } = gitInfo;
  if (worktreeRoot === null) return null;
  if (!isInside(canonCwd, worktreeRoot)) return null;

  let dir = canonCwd;
  while (true) {
    for (const name of PROJECT_CONFIG_NAMES) {
      const candidate = join(dir, name);
      const text = await local.read(candidate);
      if (text !== null) {
        return {
          location: {
            file: candidate,
            dir,
            relDir: toRelDir(worktreeRoot, dir),
          },
          text,
        };
      }
    }
    if (dir === worktreeRoot) break;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  if (linked && mainRoot !== null && mainRoot !== worktreeRoot) {
    for (const name of PROJECT_CONFIG_NAMES) {
      const candidate = join(mainRoot, name);
      const text = await local.read(candidate);
      if (text !== null) {
        return {
          location: {
            file: candidate,
            dir: mainRoot,
            relDir: "",
          },
          text,
        };
      }
    }
  }

  return null;
}

/**
 * Find the nearest `.lane.yaml` or `.lane.yml` walking from `cwd` to the worktree root,
 * falling back to the main worktree root for a linked worktree with none.
 *
 * @param {Io} local
 * @param {string} cwd
 * @returns {Promise<{ file: string, dir: string, relDir: string } | null>}
 */
export async function findProjectConfig(local, cwd) {
  const gitInfo = await discoverGitInfo(local, cwd);
  const found = await discoverProjectConfigWithInfo(local, gitInfo);
  return found ? found.location : null;
}

/**
 * @param {unknown} value
 * @returns {string | null}
 */
function coerceYamlScalarString(value) {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

/**
 * @param {unknown} value
 * @param {string} filePath
 * @param {string} key
 * @returns {string | undefined}
 */
function expectOptionalString(value, filePath, key) {
  if (value === undefined || value === null) return undefined;
  const coerced = coerceYamlScalarString(value);
  if (coerced === null) {
    throw invalidKey(filePath, key, "expected a string");
  }
  return coerced;
}

/**
 * @param {unknown} value
 * @param {string} filePath
 * @param {string} key
 * @returns {string | undefined}
 */
function expectOptionalNonEmptyString(value, filePath, key) {
  const str = expectOptionalString(value, filePath, key);
  if (str === undefined) return undefined;
  if (str.trim().length === 0) {
    throw invalidKey(filePath, key, "expected a non-empty string");
  }
  return str;
}

/**
 * @param {unknown} value
 * @param {string} filePath
 * @param {string} key
 * @returns {boolean | undefined}
 */
function expectOptionalBool(value, filePath, key) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "boolean") {
    throw invalidKey(filePath, key, "expected a boolean");
  }
  return value;
}

/**
 * @template {string} T
 * @param {unknown} value
 * @param {readonly T[]} allowed
 * @param {string} filePath
 * @param {string} key
 * @returns {T | undefined}
 */
function expectOptionalEnum(value, allowed, filePath, key) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || !allowed.includes(/** @type {T} */ (value))) {
    throw invalidKey(filePath, key, `expected one of ${allowed.join(", ")}`);
  }
  return /** @type {T} */ (value);
}

/**
 * @param {unknown} value
 * @param {string} filePath
 * @param {string} key
 * @returns {string[] | undefined}
 */
function expectOptionalStringList(value, filePath, key) {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) {
    throw invalidKey(filePath, key, "expected a list of strings");
  }
  /** @type {string[]} */
  const out = [];
  for (let i = 0; i < value.length; i++) {
    const coerced = coerceYamlScalarString(value[i]);
    if (coerced === null) {
      throw invalidKey(filePath, `${key}[${i}]`, "expected a string");
    }
    out.push(coerced);
  }
  return out;
}

/**
 * @param {unknown} value
 * @param {string} filePath
 * @param {string} key
 * @param {number} min
 * @param {number} max
 * @returns {number | null}
 */
function expectOptionalIntInRange(value, filePath, key, min, max) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw invalidKey(filePath, key, `expected an integer between ${min} and ${max}`);
  }
  return value;
}

/**
 * @param {unknown} value
 * @param {string} filePath
 * @param {string} key
 * @returns {number | undefined}
 */
function expectOptionalDurationSecs(value, filePath, key) {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "number") {
    if (!Number.isInteger(value) || value < 0 || !Number.isSafeInteger(value)) {
      throw invalidKey(filePath, key, "expected a non-negative integer number of seconds");
    }
    return value;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    const match = DURATION_RE.exec(trimmed);
    if (!match) {
      throw invalidKey(filePath, key, 'expected seconds or a duration such as "90m", "5h", or "1d"');
    }
    const amount = Number(match[1]);
    if (!Number.isSafeInteger(amount)) {
      throw invalidKey(filePath, key, "duration is too large");
    }
    const unit = match[2].toLowerCase();
    let multiplier;
    if (unit === "" || unit === "s") multiplier = 1;
    else if (unit === "m") multiplier = 60;
    else if (unit === "h") multiplier = 3600;
    else if (unit === "d") multiplier = 86400;
    else {
      throw invalidKey(filePath, key, "duration unit must be s, m, h, or d");
    }
    const secs = amount * multiplier;
    if (!Number.isSafeInteger(secs)) {
      throw invalidKey(filePath, key, "duration is too large");
    }
    return secs;
  }
  throw invalidKey(filePath, key, 'expected seconds or a duration such as "90m", "5h", or "1d"');
}

/**
 * @param {unknown} value
 * @param {string} filePath
 * @param {string} keyPath
 * @returns {PaneSpec}
 */
function parsePaneSpec(value, filePath, keyPath) {
  if (!isPlainObject(value)) {
    throw invalidKey(filePath, keyPath, "expected a pane object");
  }
  const name = expectOptionalString(value.name, filePath, `${keyPath}.name`) ?? null;
  const command = expectOptionalString(value.command, filePath, `${keyPath}.command`) ?? null;
  const zoom = expectOptionalBool(value.zoom, filePath, `${keyPath}.zoom`) ?? false;
  const rawFocus = expectOptionalBool(value.focus, filePath, `${keyPath}.focus`) ?? false;
  const focus = zoom ? true : rawFocus;
  const split =
    expectOptionalEnum(value.split, SPLIT_DIRECTIONS, filePath, `${keyPath}.split`) ?? null;
  const size = expectOptionalIntInRange(value.size, filePath, `${keyPath}.size`, 0, 65535);
  const percentage = expectOptionalIntInRange(
    value.percentage,
    filePath,
    `${keyPath}.percentage`,
    1,
    100,
  );
  const target = expectOptionalIntInRange(
    value.target,
    filePath,
    `${keyPath}.target`,
    0,
    Number.MAX_SAFE_INTEGER,
  );

  return { name, command, focus, zoom, split, size, percentage, target };
}

/**
 * @param {unknown} value
 * @param {string} filePath
 * @param {string} keyPath
 * @returns {PaneSpec[]}
 */
function parsePaneList(value, filePath, keyPath) {
  if (!Array.isArray(value)) {
    throw invalidKey(filePath, keyPath, "expected a list of panes");
  }
  return value.map((item, idx) => parsePaneSpec(item, filePath, `${keyPath}[${idx}]`));
}

/**
 * @param {unknown} value
 * @param {string} filePath
 * @param {string} keyPath
 * @returns {{ name: string | null, panes: PaneSpec[] }}
 */
function parseWindowConfig(value, filePath, keyPath) {
  if (!isPlainObject(value)) {
    throw invalidKey(filePath, keyPath, "expected a window object");
  }
  const name = expectOptionalString(value.name, filePath, `${keyPath}.name`) ?? null;
  const panes =
    value.panes === undefined || value.panes === null
      ? []
      : parsePaneList(value.panes, filePath, `${keyPath}.panes`);
  return { name, panes };
}

/**
 * @param {unknown} value
 * @param {string} filePath
 * @param {string} keyPath
 * @returns {{ copy: string[] | undefined, symlink: string[] | undefined }}
 */
function parseRawFileLists(value, filePath, keyPath) {
  if (value === undefined || value === null) {
    return { copy: undefined, symlink: undefined };
  }
  if (!isPlainObject(value)) {
    throw invalidKey(filePath, keyPath, "expected a mapping with copy/symlink lists");
  }
  return {
    copy: expectOptionalStringList(value.copy, filePath, `${keyPath}.copy`),
    symlink: expectOptionalStringList(value.symlink, filePath, `${keyPath}.symlink`),
  };
}

/**
 * @param {unknown} value
 * @param {string} filePath
 * @param {string} agentKey
 * @returns {AgentEntry}
 */
function parseAgentEntry(value, filePath, agentKey) {
  const keyPath = `agents.${agentKey}`;
  const shorthand = coerceYamlScalarString(value);
  if (shorthand !== null) {
    return { command: shorthand, type: null, args: [], env: {} };
  }
  if (!isPlainObject(value)) {
    throw invalidKey(filePath, keyPath, "expected a command string or agent mapping");
  }
  const command = expectOptionalString(value.command, filePath, `${keyPath}.command`);
  const type = expectOptionalString(value.type, filePath, `${keyPath}.type`) ?? null;
  const args = expectOptionalStringList(value.args, filePath, `${keyPath}.args`) ?? [];

  /** @type {Record<string, string | { from_env: string }>} */
  const env = {};
  if (value.env !== undefined && value.env !== null) {
    if (!isPlainObject(value.env)) {
      throw invalidKey(filePath, `${keyPath}.env`, "expected a mapping of environment variables");
    }
    for (const [envKey, envVal] of Object.entries(value.env)) {
      const envKeyPath = `${keyPath}.env.${envKey}`;
      if (!ENV_NAME_RE.test(envKey)) {
        throw invalidKey(filePath, envKeyPath, "must be a valid environment variable name");
      }
      const envScalar = coerceYamlScalarString(envVal);
      if (envScalar !== null) {
        defineOwn(env, envKey, envScalar);
      } else if (isPlainObject(envVal)) {
        const keys = Object.keys(envVal);
        if (keys.length !== 1 || keys[0] !== "from_env") {
          throw invalidKey(filePath, envKeyPath, 'expected a string or "{ from_env: NAME }"');
        }
        if (typeof envVal.from_env !== "string" || !ENV_NAME_RE.test(envVal.from_env)) {
          throw invalidKey(
            filePath,
            `${envKeyPath}.from_env`,
            "must be a valid environment variable name",
          );
        }
        defineOwn(env, envKey, { from_env: envVal.from_env });
      } else {
        throw invalidKey(filePath, envKeyPath, 'expected a string or "{ from_env: NAME }"');
      }
    }
  }

  return {
    command: command ?? type ?? agentKey,
    type,
    args,
    env,
  };
}

/**
 * @param {unknown} value
 * @param {string} filePath
 * @param {string} hostName
 * @returns {Host}
 */
function parseHostEntry(value, filePath, hostName) {
  const keyPath = `hosts.${hostName}`;
  if (!HOST_NAME_RE.test(hostName)) {
    throw invalidKey(
      filePath,
      keyPath,
      "host name must start with a letter or digit and use only letters, digits, '.', '_', or '-'",
    );
  }
  if (hostName === "local") {
    throw invalidKey(filePath, keyPath, '"local" is reserved');
  }
  if (!isPlainObject(value)) {
    throw invalidKey(filePath, keyPath, "expected a host mapping");
  }
  for (const field of Object.keys(value)) {
    if (!ALLOWED_HOST_KEYS.has(field)) {
      throw invalidKey(filePath, `${keyPath}.${field}`, `unknown host field "${field}"`);
    }
  }

  const os = expectOptionalEnum(value.os, HOST_OSES, filePath, `${keyPath}.os`);
  if (os === undefined) {
    throw invalidKey(filePath, `${keyPath}.os`, `required; expected one of ${HOST_OSES.join(", ")}`);
  }

  const projects = expectOptionalNonEmptyString(value.projects, filePath, `${keyPath}.projects`);
  if (projects === undefined) {
    throw invalidKey(filePath, `${keyPath}.projects`, "required non-empty string");
  }
  if (CONTROL_CHAR_RE.test(projects)) {
    throw invalidKey(filePath, `${keyPath}.projects`, "must not contain control characters");
  }

  /** @type {Host} */
  const host = { os, projects };
  for (const muxKey of /** @type {const} */ (["rex", "tuios", "herdr"])) {
    const val = expectOptionalNonEmptyString(value[muxKey], filePath, `${keyPath}.${muxKey}`);
    if (val !== undefined) {
      host[muxKey] = val;
    }
  }
  return host;
}

function emptyRawConfig() {
  return {
    main_branch: /** @type {string | undefined} */ (undefined),
    base_branch: /** @type {string | undefined} */ (undefined),
    worktree_dir: /** @type {string | undefined} */ (undefined),
    worktreeDirSource: /** @type {string | undefined} */ (undefined),
    window_prefix: /** @type {string | undefined} */ (undefined),
    panes: /** @type {PaneSpec[] | undefined} */ (undefined),
    windows: /** @type {Array<{ name: string | null, panes: PaneSpec[] }> | undefined} */ (undefined),
    layouts: /** @type {Record<string, { panes: PaneSpec[] }>} */ ({}),
    hook_shell: /** @type {string[] | undefined} */ (undefined),
    hookShellSource: /** @type {string | undefined} */ (undefined),
    post_create: /** @type {string[] | undefined} */ (undefined),
    pre_merge: /** @type {string[] | undefined} */ (undefined),
    pre_remove: /** @type {string[] | undefined} */ (undefined),
    agent: /** @type {string | undefined} */ (undefined),
    merge_strategy: /** @type {"merge" | "rebase" | "squash" | undefined} */ (undefined),
    merge_keep: /** @type {boolean | undefined} */ (undefined),
    confirm_unmerged_removal: /** @type {boolean | undefined} */ (undefined),
    worktree_naming: /** @type {"full" | "basename" | undefined} */ (undefined),
    worktree_prefix: /** @type {string | undefined} */ (undefined),
    files: {
      copy: /** @type {string[] | undefined} */ (undefined),
      symlink: /** @type {string[] | undefined} */ (undefined),
    },
    remote_files: {
      copy: /** @type {string[] | undefined} */ (undefined),
      symlink: /** @type {string[] | undefined} */ (undefined),
    },
    status_icons: {
      working: /** @type {string | undefined} */ (undefined),
      waiting: /** @type {string | undefined} */ (undefined),
      done: /** @type {string | undefined} */ (undefined),
    },
    auto_name: /** @type {{
      command: string | undefined,
      model: string | undefined,
      system_prompt: string | undefined,
      background: boolean | undefined,
    } | undefined} */ (undefined),
    nerdfont: /** @type {boolean | undefined} */ (undefined),
    mode: /** @type {"window" | "session" | undefined} */ (undefined),
    session_grouping: /** @type {"none" | "source_tab" | undefined} */ (undefined),
    default_session: /** @type {string | undefined} */ (undefined),
    window_placement: /** @type {"after_current" | "rightmost" | undefined} */ (undefined),
    prompt_file_only: /** @type {boolean | undefined} */ (undefined),
    placement: /** @type {string | undefined} */ (undefined),
    cleanup: {
      min_age_secs: /** @type {number | undefined} */ (undefined),
    },
    agents: /** @type {Record<string, AgentEntry>} */ ({}),
    hosts: /** @type {Record<string, Host>} */ ({}),
    github: {
      author: /** @type {string | null} */ (null),
      reviewer: /** @type {string | null} */ (null),
    },
    parity: {
      repo: /** @type {string | null} */ (null),
    },
  };
}

/**
 * @param {string} text
 * @param {string} filePath
 * @param {{ allowUserOnly: boolean }} opts
 */
function parseRawConfig(text, filePath, { allowUserOnly }) {
  let parsed;
  try {
    parsed = parseYaml(text);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new LaneError("error", `${filePath}: ${msg}`);
  }

  const out = emptyRawConfig();
  if (parsed === null || parsed === undefined) {
    return out;
  }
  if (!isPlainObject(parsed)) {
    throw new LaneError("error", `${filePath}: config root must be a YAML mapping`);
  }

  out.main_branch = expectOptionalString(parsed.main_branch, filePath, "main_branch");
  out.base_branch = expectOptionalString(parsed.base_branch, filePath, "base_branch");
  out.worktree_dir = expectOptionalString(parsed.worktree_dir, filePath, "worktree_dir");
  if (out.worktree_dir !== undefined) {
    out.worktreeDirSource = filePath;
  }
  out.window_prefix = expectOptionalString(parsed.window_prefix, filePath, "window_prefix");
  out.worktree_prefix = expectOptionalString(parsed.worktree_prefix, filePath, "worktree_prefix");
  out.agent = expectOptionalNonEmptyString(parsed.agent, filePath, "agent");
  out.default_session = expectOptionalString(parsed.default_session, filePath, "default_session");
  out.placement = expectOptionalString(parsed.placement, filePath, "placement");

  out.merge_keep = expectOptionalBool(parsed.merge_keep, filePath, "merge_keep");
  out.confirm_unmerged_removal = expectOptionalBool(
    parsed.confirm_unmerged_removal,
    filePath,
    "confirm_unmerged_removal",
  );
  out.nerdfont = expectOptionalBool(parsed.nerdfont, filePath, "nerdfont");
  out.prompt_file_only = expectOptionalBool(parsed.prompt_file_only, filePath, "prompt_file_only");

  out.merge_strategy = expectOptionalEnum(
    parsed.merge_strategy,
    MERGE_STRATEGIES,
    filePath,
    "merge_strategy",
  );
  out.worktree_naming = expectOptionalEnum(
    parsed.worktree_naming,
    WORKTREE_NAMINGS,
    filePath,
    "worktree_naming",
  );
  out.mode = expectOptionalEnum(parsed.mode, MUX_MODES, filePath, "mode");
  out.window_placement = expectOptionalEnum(
    parsed.window_placement,
    WINDOW_PLACEMENTS,
    filePath,
    "window_placement",
  );
  out.session_grouping = expectOptionalEnum(
    parsed.session_grouping,
    SESSION_GROUPINGS,
    filePath,
    "session_grouping",
  );

  if (parsed.hook_shell !== undefined && parsed.hook_shell !== null) {
    out.hook_shell = expectOptionalStringList(parsed.hook_shell, filePath, "hook_shell");
    out.hookShellSource = filePath;
  }

  out.post_create = expectOptionalStringList(parsed.post_create, filePath, "post_create");
  out.pre_merge = expectOptionalStringList(parsed.pre_merge, filePath, "pre_merge");
  out.pre_remove = expectOptionalStringList(parsed.pre_remove, filePath, "pre_remove");

  out.files = parseRawFileLists(parsed.files, filePath, "files");
  out.remote_files = parseRawFileLists(parsed.remote_files, filePath, "remote_files");

  if (parsed.panes !== undefined && parsed.panes !== null) {
    out.panes = parsePaneList(parsed.panes, filePath, "panes");
  }
  if (parsed.windows !== undefined && parsed.windows !== null) {
    if (!Array.isArray(parsed.windows)) {
      throw invalidKey(filePath, "windows", "expected a list of windows");
    }
    out.windows = parsed.windows.map((win, idx) =>
      parseWindowConfig(win, filePath, `windows[${idx}]`),
    );
  }

  if (parsed.layouts !== undefined && parsed.layouts !== null) {
    if (!isPlainObject(parsed.layouts)) {
      throw invalidKey(filePath, "layouts", "expected a mapping of layout names to layouts");
    }
    for (const [name, layoutVal] of Object.entries(parsed.layouts)) {
      const keyPath = `layouts.${name}`;
      if (!isPlainObject(layoutVal)) {
        throw invalidKey(filePath, keyPath, "expected a layout mapping with panes");
      }
      if (layoutVal.panes === undefined || layoutVal.panes === null) {
        throw invalidKey(filePath, `${keyPath}.panes`, "required list of panes");
      }
      defineOwn(out.layouts, name, {
        panes: parsePaneList(layoutVal.panes, filePath, `${keyPath}.panes`),
      });
    }
  }

  if (parsed.status_icons !== undefined && parsed.status_icons !== null) {
    if (!isPlainObject(parsed.status_icons)) {
      throw invalidKey(filePath, "status_icons", "expected a mapping");
    }
    out.status_icons = {
      working: expectOptionalString(parsed.status_icons.working, filePath, "status_icons.working"),
      waiting: expectOptionalString(parsed.status_icons.waiting, filePath, "status_icons.waiting"),
      done: expectOptionalString(parsed.status_icons.done, filePath, "status_icons.done"),
    };
  }

  if (parsed.auto_name !== undefined && parsed.auto_name !== null) {
    if (!isPlainObject(parsed.auto_name)) {
      throw invalidKey(filePath, "auto_name", "expected a mapping");
    }
    out.auto_name = {
      command: allowUserOnly
        ? expectOptionalString(parsed.auto_name.command, filePath, "auto_name.command")
        : undefined,
      model: expectOptionalString(parsed.auto_name.model, filePath, "auto_name.model"),
      system_prompt: expectOptionalString(
        parsed.auto_name.system_prompt,
        filePath,
        "auto_name.system_prompt",
      ),
      background: expectOptionalBool(parsed.auto_name.background, filePath, "auto_name.background"),
    };
  }

  if (parsed.cleanup !== undefined && parsed.cleanup !== null) {
    if (!isPlainObject(parsed.cleanup)) {
      throw invalidKey(filePath, "cleanup", "expected a mapping");
    }
    for (const field of Object.keys(parsed.cleanup)) {
      if (!ALLOWED_CLEANUP_KEYS.has(field)) {
        throw invalidKey(filePath, `cleanup.${field}`, `unknown cleanup field "${field}"`);
      }
    }
    out.cleanup = {
      min_age_secs: expectOptionalDurationSecs(
        parsed.cleanup.min_age,
        filePath,
        "cleanup.min_age",
      ),
    };
  }

  if (allowUserOnly) {
    if (parsed.agents !== undefined && parsed.agents !== null) {
      if (!isPlainObject(parsed.agents)) {
        throw invalidKey(filePath, "agents", "expected a mapping of agent definitions");
      }
      for (const [agentKey, entryVal] of Object.entries(parsed.agents)) {
        defineOwn(out.agents, agentKey, parseAgentEntry(entryVal, filePath, agentKey));
      }
    }

    if (parsed.hosts !== undefined && parsed.hosts !== null) {
      if (!isPlainObject(parsed.hosts)) {
        throw invalidKey(filePath, "hosts", "expected a mapping of host definitions");
      }
      for (const [hostName, hostVal] of Object.entries(parsed.hosts)) {
        defineOwn(out.hosts, hostName, parseHostEntry(hostVal, filePath, hostName));
      }
    }

    if (parsed.github !== undefined && parsed.github !== null) {
      if (!isPlainObject(parsed.github)) {
        throw invalidKey(filePath, "github", "expected a mapping");
      }
      for (const field of Object.keys(parsed.github)) {
        if (!ALLOWED_GITHUB_KEYS.has(field)) {
          throw invalidKey(filePath, `github.${field}`, `unknown github field "${field}"`);
        }
      }
      out.github = {
        author: expectOptionalNonEmptyString(parsed.github.author, filePath, "github.author") ?? null,
        reviewer:
          expectOptionalNonEmptyString(parsed.github.reviewer, filePath, "github.reviewer") ?? null,
      };
    }

    if (parsed.parity !== undefined && parsed.parity !== null) {
      if (!isPlainObject(parsed.parity)) {
        throw invalidKey(filePath, "parity", "expected a mapping");
      }
      for (const field of Object.keys(parsed.parity)) {
        if (!ALLOWED_PARITY_KEYS.has(field)) {
          throw invalidKey(filePath, `parity.${field}`, `unknown parity field "${field}"`);
        }
      }
      out.parity = {
        repo: expectOptionalNonEmptyString(parsed.parity.repo, filePath, "parity.repo") ?? null,
      };
    }
  }

  return out;
}

/**
 * @param {string[] | undefined} userList
 * @param {string[] | undefined} projectList
 * @returns {string[] | undefined}
 */
function mergeListWithGlobal(userList, projectList) {
  if (projectList === undefined) return userList ? [...userList] : undefined;
  if (!projectList.includes(GLOBAL_PLACEHOLDER)) return [...projectList];
  const globalItems = userList ?? [];
  /** @type {string[]} */
  const result = [];
  for (const item of projectList) {
    if (item === GLOBAL_PLACEHOLDER) {
      result.push(...globalItems);
    } else {
      result.push(item);
    }
  }
  return result;
}

/**
 * @param {ReturnType<typeof emptyRawConfig>} user
 * @param {ReturnType<typeof emptyRawConfig>} project
 */
function mergeRawConfigs(user, project) {
  /** @type {Record<string, { panes: PaneSpec[] }>} */
  const layouts = {};
  for (const [name, layout] of Object.entries(user.layouts)) {
    defineOwn(layouts, name, layout);
  }
  for (const [name, layout] of Object.entries(project.layouts)) {
    defineOwn(layouts, name, layout);
  }

  let panes = project.panes !== undefined ? project.panes : user.panes;
  let windows = project.windows !== undefined ? project.windows : user.windows;
  if (windows !== undefined && panes !== undefined) {
    if (project.windows !== undefined) {
      panes = undefined;
    } else {
      windows = undefined;
    }
  }

  const worktree_naming =
    project.worktree_naming === "basename" ? "basename" : (user.worktree_naming ?? "full");

  const auto_name =
    user.auto_name === undefined && project.auto_name === undefined
      ? null
      : {
          command: user.auto_name?.command ?? null,
          model: project.auto_name?.model ?? user.auto_name?.model ?? null,
          system_prompt:
            project.auto_name?.system_prompt ?? user.auto_name?.system_prompt ?? null,
          background: project.auto_name?.background ?? user.auto_name?.background ?? false,
        };

  return {
    main_branch: project.main_branch !== undefined ? project.main_branch : user.main_branch,
    base_branch: project.base_branch !== undefined ? project.base_branch : user.base_branch,
    worktree_dir: project.worktree_dir !== undefined ? project.worktree_dir : user.worktree_dir,
    worktreeDirSource:
      project.worktree_dir !== undefined ? project.worktreeDirSource : user.worktreeDirSource,
    window_prefix:
      project.window_prefix !== undefined ? project.window_prefix : user.window_prefix,
    panes,
    windows,
    layouts,
    hook_shell: project.hook_shell !== undefined ? project.hook_shell : user.hook_shell,
    hookShellSource:
      project.hook_shell !== undefined ? project.hookShellSource : user.hookShellSource,
    post_create: mergeListWithGlobal(user.post_create, project.post_create),
    pre_merge: mergeListWithGlobal(user.pre_merge, project.pre_merge),
    pre_remove: mergeListWithGlobal(user.pre_remove, project.pre_remove),
    agent: project.agent !== undefined ? project.agent : user.agent,
    merge_strategy:
      project.merge_strategy !== undefined ? project.merge_strategy : user.merge_strategy,
    merge_keep: project.merge_keep !== undefined ? project.merge_keep : user.merge_keep,
    confirm_unmerged_removal:
      project.confirm_unmerged_removal !== undefined
        ? project.confirm_unmerged_removal
        : user.confirm_unmerged_removal,
    worktree_naming,
    worktree_prefix:
      project.worktree_prefix !== undefined ? project.worktree_prefix : user.worktree_prefix,
    files: {
      copy: mergeListWithGlobal(user.files.copy, project.files.copy),
      symlink: mergeListWithGlobal(user.files.symlink, project.files.symlink),
    },
    remote_files: {
      copy: mergeListWithGlobal(user.remote_files.copy, project.remote_files.copy),
      symlink: mergeListWithGlobal(user.remote_files.symlink, project.remote_files.symlink),
    },
    status_icons: {
      working:
        project.status_icons.working !== undefined
          ? project.status_icons.working
          : user.status_icons.working,
      waiting:
        project.status_icons.waiting !== undefined
          ? project.status_icons.waiting
          : user.status_icons.waiting,
      done:
        project.status_icons.done !== undefined
          ? project.status_icons.done
          : user.status_icons.done,
    },
    auto_name,
    nerdfont: project.nerdfont !== undefined ? project.nerdfont : user.nerdfont,
    mode: project.mode !== undefined ? project.mode : user.mode,
    session_grouping:
      project.session_grouping !== undefined ? project.session_grouping : user.session_grouping,
    default_session:
      project.default_session !== undefined ? project.default_session : user.default_session,
    window_placement:
      project.window_placement !== undefined ? project.window_placement : user.window_placement,
    prompt_file_only:
      project.prompt_file_only !== undefined ? project.prompt_file_only : user.prompt_file_only,
    placement: project.placement !== undefined ? project.placement : user.placement,
    cleanup: {
      min_age_secs:
        project.cleanup.min_age_secs !== undefined
          ? project.cleanup.min_age_secs
          : user.cleanup.min_age_secs,
    },
    agents: user.agents,
    hosts: user.hosts,
    github: user.github,
    parity: user.parity,
  };
}

/**
 * @param {string} str
 * @returns {boolean}
 */
function containsPua(str) {
  for (const ch of str) {
    const cp = ch.codePointAt(0);
    if (cp !== undefined && ((cp >= 0xe000 && cp <= 0xf8ff) || (cp >= 0xf0000 && cp <= 0xfffff))) {
      return true;
    }
  }
  return false;
}

/**
 * @param {string} template
 * @param {string} filePath
 */
function validateWorktreeDirTemplate(template, filePath) {
  let cursor = 0;
  while (cursor < template.length) {
    const open = template.indexOf("{", cursor);
    if (open === -1) break;
    const close = template.indexOf("}", open);
    if (close === -1) {
      throw invalidKey(filePath, "worktree_dir", `unterminated '{' in template "${template}"`);
    }
    const token = template.slice(open, close + 1);
    if (token !== PROJECT_PLACEHOLDER) {
      throw invalidKey(
        filePath,
        "worktree_dir",
        `unknown placeholder "${token}" in "${template}" (only "{project}" is supported)`,
      );
    }
    cursor = close + 1;
  }
}

/**
 * @param {string} template
 * @param {string} projectName
 * @returns {string}
 */
function expandProjectPlaceholder(template, projectName) {
  return template.replaceAll(PROJECT_PLACEHOLDER, () => projectName);
}

/**
 * @param {string} pathStr
 * @returns {string}
 */
function expandLeadingTilde(pathStr) {
  const home = homedir();
  if (pathStr === "~") return home;
  if (pathStr.startsWith("~/") || pathStr.startsWith("~\\")) {
    const rest = pathStr.slice(2);
    return rest.length === 0 ? home : joinRawPath(home, rest);
  }
  return pathStr;
}

/**
 * @param {string} template
 * @param {string} filePath
 * @param {string | null} mainRoot
 * @param {string | null} projectName
 * @returns {string}
 */
function expandWorktreeDir(template, filePath, mainRoot, projectName) {
  validateWorktreeDirTemplate(template, filePath);
  const tildeExpanded = expandLeadingTilde(template);
  const withProject =
    projectName !== null ? expandProjectPlaceholder(tildeExpanded, projectName) : tildeExpanded;
  if (isAbsolute(withProject) || mainRoot === null) {
    return withProject;
  }
  return normalize(join(mainRoot, withProject));
}

/**
 * @param {Io} local
 * @param {string} dir
 * @returns {Promise<boolean>}
 */
async function hasLockfileInDir(local, dir) {
  for (const name of NODE_LOCKFILES) {
    if (await pathExistsForDefaults(local, join(dir, name), { regularFileOnly: true })) {
      return true;
    }
  }
  return false;
}

/**
 * @param {Io} local
 * @param {string} defaultsRoot
 * @returns {Promise<boolean>}
 */
async function hasNodeLockfile(local, defaultsRoot) {
  if (await hasLockfileInDir(local, defaultsRoot)) {
    return true;
  }
  let entries;
  try {
    entries = await readdir(defaultsRoot, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    if (!entry.isDirectory()) continue;
    if (await hasLockfileInDir(local, join(defaultsRoot, entry.name))) {
      return true;
    }
  }
  return false;
}

/**
 * @param {string | null} primaryCommand
 * @returns {PaneSpec[]}
 */
function buildDefaultPanes(primaryCommand) {
  return [
    {
      name: null,
      command: primaryCommand,
      focus: true,
      zoom: false,
      split: null,
      size: null,
      percentage: null,
      target: null,
    },
    {
      name: null,
      command: "clear",
      focus: false,
      zoom: false,
      split: "horizontal",
      size: null,
      percentage: null,
      target: null,
    },
  ];
}

/**
 * @template T
 * @param {T} value
 * @returns {T}
 */
function deepFreeze(value) {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (!Object.isFrozen(value)) {
    Object.freeze(value);
  }
  for (const key of Object.keys(value)) {
    deepFreeze(/** @type {Record<string, unknown>} */ (value)[key]);
  }
  return value;
}

/**
 * @param {ReturnType<typeof mergeRawConfigs>} merged
 * @param {{
 *   local: Io,
 *   location: { file: string, dir: string, relDir: string } | null,
 *   defaultsRoot: string,
 *   mainRoot: string | null,
 *   projectName: string | null,
 *   cliAgent: string | undefined,
 *   cliLayout: string | undefined,
 *   hasExplicitAgent: boolean,
 * }} ctx
 * @returns {Promise<Config>}
 */
async function normalizeConfig(merged, ctx) {
  const { local, location, defaultsRoot, mainRoot, projectName, cliAgent, cliLayout, hasExplicitAgent } =
    ctx;

  const agent = cliAgent ?? merged.agent ?? DEFAULT_AGENT;

  const puaCandidates = [
    merged.status_icons.working,
    merged.status_icons.waiting,
    merged.status_icons.done,
    merged.window_prefix,
    merged.worktree_prefix,
  ];
  const hasPua = puaCandidates.some((val) => typeof val === "string" && containsPua(val));
  const nerdfont = merged.nerdfont !== undefined ? merged.nerdfont : hasPua;

  const rawWindowPrefix =
    merged.window_prefix !== undefined
      ? merged.window_prefix
      : nerdfont
        ? NERDFONT_WINDOW_PREFIX
        : DEFAULT_WINDOW_PREFIX;
  const windowPrefix =
    projectName !== null && rawWindowPrefix.includes(PROJECT_PLACEHOLDER)
      ? expandProjectPlaceholder(rawWindowPrefix, projectName)
      : rawWindowPrefix;

  const trimmedDefaultSession = merged.default_session?.trim() ?? "";
  const defaultSession = trimmedDefaultSession.length > 0 ? trimmedDefaultSession : null;

  const trimmedPlacement = merged.placement?.trim() ?? "";
  const placement = trimmedPlacement.length > 0 ? trimmedPlacement : null;

  const worktree_dir =
    merged.worktree_dir !== undefined
      ? expandWorktreeDir(
          merged.worktree_dir,
          merged.worktreeDirSource ?? "<config>",
          mainRoot,
          projectName,
        )
      : null;

  if (merged.hook_shell !== undefined) {
    const shellSource = merged.hookShellSource ?? "<config>";
    if (merged.hook_shell.length === 0) {
      throw invalidKey(shellSource, "hook_shell", "must contain an executable");
    }
    if (merged.hook_shell[0].trim().length === 0) {
      throw invalidKey(shellSource, "hook_shell", "executable must not be empty");
    }
  }

  /** @type {Array<{ name: string | null, panes: PaneSpec[] }>} */
  let windows;
  let fromWindowsKey = false;

  if (cliLayout !== undefined) {
    const layoutNames = Object.keys(merged.layouts).sort();
    if (layoutNames.length === 0) {
      throw new LaneError(
        "error",
        `Layout '${cliLayout}' requested but no layouts are defined in config`,
      );
    }
    if (!Object.hasOwn(merged.layouts, cliLayout)) {
      throw new LaneError(
        "error",
        `Layout '${cliLayout}' not found. Available layouts: ${layoutNames.join(", ")}`,
      );
    }
    windows = [{ name: null, panes: merged.layouts[cliLayout].panes }];
    fromWindowsKey = false;
  } else if (merged.windows !== undefined) {
    windows = merged.windows;
    fromWindowsKey = true;
  } else if (merged.panes !== undefined) {
    windows = [{ name: null, panes: merged.panes }];
    fromWindowsKey = false;
  } else {
    const hasClaudeMd = await pathExistsForDefaults(local, join(defaultsRoot, "CLAUDE.md"));
    const primaryCommand = hasExplicitAgent || hasClaudeMd ? "<agent>" : null;
    windows = [{ name: null, panes: buildDefaultPanes(primaryCommand) }];
    fromWindowsKey = false;
  }

  let preRemove;
  if (merged.pre_remove === undefined) {
    preRemove = (await hasNodeLockfile(local, defaultsRoot)) ? [NODE_MODULES_CLEANUP_SCRIPT] : [];
  } else {
    preRemove = merged.pre_remove.map((hook) =>
      hook.trim() === CLEANUP_NODE_MODULES_PLACEHOLDER ? NODE_MODULES_CLEANUP_SCRIPT : hook,
    );
  }

  /** @type {SessionLayout} */
  const layout = {
    windows,
    fromWindowsKey,
    mode: merged.mode ?? "session",
    windowPlacement: merged.window_placement ?? "after_current",
    sessionGrouping: merged.session_grouping ?? "none",
    windowPrefix,
    defaultSession,
    promptFileOnly: merged.prompt_file_only ?? false,
  };

  /** @type {Hooks} */
  const hooks = {
    shell: merged.hook_shell ?? null,
    post_create: merged.post_create ?? [],
    pre_merge: merged.pre_merge ?? [],
    pre_remove: preRemove,
  };

  /** @type {FileLists} */
  const files = {
    copy: merged.files.copy ?? [],
    symlink: merged.files.symlink ?? [],
  };

  /** @type {FileLists} */
  const remote_files = {
    copy: merged.remote_files.copy ?? [],
    symlink: merged.remote_files.symlink ?? [],
  };

  /** @type {Config} */
  const config = {
    location,
    main_branch: merged.main_branch ?? null,
    base_branch: merged.base_branch ?? null,
    worktree_dir,
    worktree_naming: merged.worktree_naming,
    worktree_prefix: merged.worktree_prefix ?? null,
    layout,
    agent,
    agents: merged.agents,
    hooks,
    files,
    remote_files,
    merge_strategy: merged.merge_strategy ?? null,
    merge_keep: merged.merge_keep ?? false,
    confirm_unmerged_removal: merged.confirm_unmerged_removal ?? true,
    auto_name: merged.auto_name,
    nerdfont,
    status_icons: {
      working: merged.status_icons.working ?? DEFAULT_STATUS_ICONS.working,
      waiting: merged.status_icons.waiting ?? DEFAULT_STATUS_ICONS.waiting,
      done: merged.status_icons.done ?? DEFAULT_STATUS_ICONS.done,
    },
    placement,
    hosts: merged.hosts,
    cleanup: {
      min_age_secs: merged.cleanup.min_age_secs ?? DEFAULT_CLEANUP_MIN_AGE_SECS,
    },
    github: merged.github,
    parity: merged.parity,
  };

  return deepFreeze(config);
}

/**
 * Find and merge user config, project config, and the hosts table into a normalized, deeply frozen `Config`.
 *
 * @param {Io} local
 * @param {{ configDir: string, cwd: string, projectFile?: string, agent?: string, layout?: string }} opts
 * @returns {Promise<Config>}
 */
export async function loadConfig(local, opts) {
  const { configDir, cwd, projectFile } = opts;

  let userRaw = emptyRawConfig();
  for (const name of USER_CONFIG_NAMES) {
    const candidate = join(configDir, name);
    const text = await local.read(candidate);
    if (text !== null) {
      userRaw = parseRawConfig(text, candidate, { allowUserOnly: true });
      break;
    }
  }

  const gitInfo = await discoverGitInfo(local, cwd);

  let projectRaw = emptyRawConfig();
  /** @type {{ file: string, dir: string, relDir: string } | null} */
  let location = null;

  if (projectFile !== undefined && projectFile !== null) {
    if (typeof projectFile !== "string" || projectFile.trim().length === 0) {
      throw new LaneError("error", "--config path must not be empty");
    }
    const rawPath = joinRawPath(cwd, projectFile);
    let fileStat = null;
    try {
      fileStat = await stat(rawPath);
    } catch (err) {
      if (!(err && typeof err === "object" && "code" in err && err.code === "ENOENT")) {
        throw new LaneError(
          "error",
          `Config file not found: ${projectFile}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    if (fileStat !== null) {
      if (fileStat.isDirectory()) {
        throw new LaneError(
          "error",
          `--config path must be a file, not a directory: ${projectFile}`,
        );
      }
      if (!fileStat.isFile()) {
        throw new LaneError("error", `--config path must be a regular file: ${projectFile}`);
      }
    }
    const absPath =
      fileStat !== null
        ? await canonOrSelf(rawPath)
        : isAbsolute(projectFile)
          ? projectFile
          : resolve(cwd, projectFile);
    const text = await local.read(absPath);
    if (text === null) {
      throw new LaneError("error", `Config file not found: ${projectFile}`);
    }
    location = { file: absPath, dir: dirname(absPath), relDir: "" };
    projectRaw = parseRawConfig(text, absPath, { allowUserOnly: false });
  } else {
    const found = await discoverProjectConfigWithInfo(local, gitInfo);
    if (found !== null) {
      location = found.location;
      projectRaw = parseRawConfig(found.text, found.location.file, { allowUserOnly: false });
    }
  }

  const defaultsRoot =
    location !== null && gitInfo.worktreeRoot !== null && isInside(location.dir, gitInfo.worktreeRoot)
      ? location.dir
      : (gitInfo.worktreeRoot ?? gitInfo.canonCwd);

  const cliAgent = opts.agent !== undefined && opts.agent !== null ? opts.agent : undefined;
  if (cliAgent !== undefined && (typeof cliAgent !== "string" || cliAgent.trim().length === 0)) {
    throw new LaneError("error", 'invalid "--agent": expected a non-empty string');
  }
  const cliLayout = opts.layout !== undefined && opts.layout !== null ? opts.layout : undefined;
  const hasExplicitAgent =
    cliAgent !== undefined || projectRaw.agent !== undefined || userRaw.agent !== undefined;

  const merged = mergeRawConfigs(userRaw, projectRaw);

  return normalizeConfig(merged, {
    local,
    location,
    defaultsRoot,
    mainRoot: gitInfo.mainRoot,
    projectName: gitInfo.projectName,
    cliAgent,
    cliLayout,
    hasExplicitAgent,
  });
}

/**
 * @param {string[]} configuredNames
 * @param {string} name
 * @returns {string}
 */
function unknownHostMessage(configuredNames, name) {
  if (configuredNames.length === 0) {
    return `Unknown host '${name}': no hosts are configured. Define hosts.${name} in your user config`;
  }
  return `Unknown host '${name}' (configured: ${configuredNames.join(", ")})`;
}

/**
 * Return the configured `Host` entry for `name`, or `null` for `"local"`.
 *
 * @param {Config} config
 * @param {string} name
 * @returns {Host | null}
 */
export function hostFor(config, name) {
  if (typeof name !== "string") {
    throw new LaneError("error", "Host name must be a string");
  }
  if (name.trim() === "local") {
    return null;
  }
  const hosts = config?.hosts ?? {};
  if (Object.hasOwn(hosts, name)) {
    return hosts[name];
  }
  throw new LaneError("error", unknownHostMessage(Object.keys(hosts).sort(), name));
}

/**
 * Resolve execution placement from `--remote [NAME]`, `--local`, and `config.placement`.
 *
 * @param {Config} config
 * @param {{ remote?: boolean | string | null, local?: boolean }} [opts]
 * @returns {string}
 */
export function resolvePlacement(config, opts = {}) {
  if (opts?.local) {
    return "local";
  }

  const hosts = config?.hosts ?? {};
  const configuredNames = Object.keys(hosts).sort();
  const hasHost = (/** @type {string} */ candidate) => Object.hasOwn(hosts, candidate);

  const rawPlacement = typeof config?.placement === "string" ? config.placement.trim() : "";
  const placement = rawPlacement.length > 0 && rawPlacement !== "local" ? rawPlacement : null;
  const remote = opts?.remote;

  if (typeof remote === "string") {
    if (remote.trim() === "local") {
      return "local";
    }
    if (hasHost(remote)) {
      return remote;
    }
    const base = unknownHostMessage(configuredNames, remote);
    throw new LaneError(
      "error",
      `${base}. If '${remote}' is the branch name, put it before --remote or name the host explicitly (--remote <host> ${remote})`,
    );
  }

  if (remote === true) {
    if (placement !== null && hasHost(placement)) {
      return placement;
    }
    if (configuredNames.length === 1) {
      return configuredNames[0];
    }
    if (configuredNames.length === 0) {
      throw new LaneError(
        "error",
        "--remote: no hosts are configured. Define one under `hosts:` in your user config",
      );
    }
    throw new LaneError(
      "error",
      `--remote needs a name when several hosts are configured (${configuredNames.join(", ")}): use --remote <name>`,
    );
  }

  if (placement === null || configuredNames.length === 0) {
    return "local";
  }
  if (hasHost(placement)) {
    return placement;
  }
  throw new LaneError(
    "error",
    `placement '${placement}' does not name a configured host (configured: ${configuredNames.join(", ")}). Fix \`placement\` in your config or pass --local`,
  );
}
