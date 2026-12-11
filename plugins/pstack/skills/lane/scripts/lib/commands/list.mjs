import { realpathSync } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, relative } from "node:path";
import { LaneError } from "../errors.mjs";
import {
  currentBranch,
  defaultBranch,
  isClean,
  isHostLaneMerged,
  isMerged,
  mainWorktreeRoot,
  normalizeGitPath,
  probeGitDir,
} from "../git.mjs";
import { listPrs } from "../github.mjs";
import { allLanes, listLanes, listPointers, projectOf } from "../lanes.mjs";
import { laneStatus } from "../status.mjs";

/**
 * @typedef {import("../types.mjs").AgentObservation} AgentObservation
 * @typedef {import("../types.mjs").Command} Command
 * @typedef {import("../types.mjs").Config} Config
 * @typedef {import("../types.mjs").Context} Context
 * @typedef {import("../types.mjs").Lane} Lane
 * @typedef {import("../types.mjs").LaneDriver} LaneDriver
 * @typedef {import("../types.mjs").Pr} Pr
 */

/**
 * @typedef {object} ListRow
 * @property {string} project
 * @property {string} project_path
 * @property {string} handle
 * @property {string} branch
 * @property {boolean} detached
 * @property {string} path
 * @property {boolean} is_main
 * @property {"window" | "session"} mode
 * @property {boolean} has_uncommitted_changes
 * @property {boolean | null} is_open
 * @property {string[]} agent_statuses
 * @property {number | null} created_at
 * @property {string} [remote]
 * @property {boolean} unmerged
 * @property {Lane["homecoming"]} homecoming
 * @property {boolean} connected
 * @property {Pr | null} pr
 */

const ANSI_ESCAPE_RE = /\x1b\[[0-9;]*m/g;
const ANSI_RESET = "\x1b[0m";

const DEFAULT_STATUS_ICONS = Object.freeze({
  working: "🤖",
  waiting: "💬",
  done: "✅",
});

/**
 * Format an age in seconds as a compact string (`<1m`, `Nm`, `Nh`, `Nd`, `Nw`, `Nmo`, `Ny`).
 *
 * @param {number} secs
 * @returns {string}
 */
export function formatCompactAge(secs) {
  const s = Number.isFinite(secs) && secs > 0 ? Math.floor(secs) : 0;
  if (s < 60) return "<1m";
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  if (s < 7 * 86400) return `${Math.floor(s / 86400)}d`;
  if (s < 30 * 86400) return `${Math.floor(s / (7 * 86400))}w`;
  if (s < 365 * 86400) return `${Math.floor(s / (30 * 86400))}mo`;
  return `${Math.floor(s / (365 * 86400))}y`;
}

/**
 * Format a PR summary cell (`#<number> <ansi-color><icon>\x1b[0m`) or `-`.
 *
 * @param {Pr | null | undefined} pr
 * @param {boolean} nerdfont
 * @returns {string}
 */
export function formatPrStatus(pr, nerdfont) {
  if (!pr) return "-";
  let color;
  let icon;
  if (pr.state === "open" && pr.draft) {
    color = "\x1b[90m";
    icon = nerdfont ? "\u{f177}" : "○";
  } else if (pr.state === "open") {
    color = "\x1b[32m";
    icon = nerdfont ? "\u{f407}" : "●";
  } else if (pr.state === "merged") {
    color = "\x1b[35m";
    icon = nerdfont ? "\u{f419}" : "◆";
  } else {
    color = "\x1b[31m";
    icon = nerdfont ? "\u{f406}" : "×";
  }
  return `#${pr.number} ${color}${icon}${ANSI_RESET}`;
}

/**
 * Format agent statuses for the `AGENT` column.
 *
 * @param {string[]} statuses
 * @param {Pick<Config, "status_icons"> | null | undefined} config
 * @param {boolean} useIcons
 * @returns {string}
 */
export function formatAgentStatus(statuses, config, useIcons) {
  if (!Array.isArray(statuses) || statuses.length === 0) return "-";

  const icons = config?.status_icons ?? DEFAULT_STATUS_ICONS;
  /** @param {string} status */
  const labelFor = (status) => {
    if (!useIcons) return status;
    if (status === "working") return icons.working ?? DEFAULT_STATUS_ICONS.working;
    if (status === "waiting") return icons.waiting ?? DEFAULT_STATUS_ICONS.waiting;
    if (status === "done") return icons.done ?? DEFAULT_STATUS_ICONS.done;
    return status;
  };

  if (statuses.length === 1) {
    return labelFor(statuses[0]);
  }

  /** @type {Map<string, number>} */
  const counts = new Map();
  for (const s of statuses) {
    counts.set(s, (counts.get(s) ?? 0) + 1);
  }

  const orderedKeys = ["working", "waiting", "done"];
  for (const key of counts.keys()) {
    if (!orderedKeys.includes(key)) {
      orderedKeys.push(key);
    }
  }

  /** @type {string[]} */
  const parts = [];
  for (const status of orderedKeys) {
    const count = counts.get(status);
    if (!count) continue;
    const label = labelFor(status);
    parts.push(`${count}${label}`);
  }
  return parts.join(" ");
}

/**
 * Format the parenthetical place suffix for a remote lane path.
 *
 * @param {Lane["homecoming"]} homecoming
 * @param {boolean} connected
 * @returns {string}
 */
export function formatRemotePlace(homecoming, connected) {
  if (homecoming?.stage === "merged") return "merged, cleanup pending";
  if (homecoming?.stage === "pulled") return "pulled, cleanup pending";
  if (homecoming?.stage === "hydrating" || homecoming?.stage === "conflicted") {
    return "merge in progress";
  }
  if (!connected) return "disconnected";
  return "";
}

/**
 * Filter rows by `[FILTER]...` tokens with handle-first precedence per token.
 * Each token matches `row.handle` first (preferring linked worktrees over `is_main`);
 * only if no row's handle matches does it match `row.branch`.
 *
 * @template {{ handle: string, branch: string | null, is_main?: boolean }} T
 * @param {T[]} rows
 * @param {string[]} filter
 * @returns {T[]}
 */
export function filterLocalRows(rows, filter) {
  if (!Array.isArray(filter) || filter.length === 0) return rows;

  /** @type {Set<T>} */
  const matched = new Set();
  for (const token of filter) {
    const byHandle = rows.filter((row) => row.handle === token);
    if (byHandle.length > 0) {
      const linked = byHandle.filter((row) => !row.is_main);
      const chosen = linked.length > 0 ? linked : byHandle;
      for (const row of chosen) matched.add(row);
      continue;
    }
    for (const row of rows) {
      if (row.branch === token) {
        matched.add(row);
      }
    }
  }

  return rows.filter((row) => matched.has(row));
}

/**
 * @param {string} text
 * @returns {number}
 */
export function visibleWidth(text) {
  const plain = text.replace(ANSI_ESCAPE_RE, "");
  let width = 0;
  for (const ch of plain) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp === 0xfe0f || cp === 0xfe0e || cp === 0x200d) continue;
    if (
      (cp >= 0x23f0 && cp <= 0x23f3) ||
      cp === 0x26a0 ||
      cp === 0x26a1 ||
      cp === 0x2705 ||
      cp === 0x274c ||
      (cp >= 0x1f300 && cp <= 0x1faff) ||
      (cp >= 0x1100 && cp <= 0x115f) ||
      (cp >= 0x2e80 && cp <= 0xa4cf) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xff01 && cp <= 0xff60)
    ) {
      width += 2;
    } else {
      width += 1;
    }
  }
  return width;
}

/**
 * Render the blank-style aligned table with single-space column padding.
 *
 * @param {Array<{
 *   project?: string,
 *   branch: string,
 *   age: string,
 *   pr?: string,
 *   agent: string,
 *   mux: string,
 *   unmerged: string,
 *   path: string,
 * }>} rows
 * @param {{ showProject: boolean, showPr: boolean }} opts
 * @returns {string}
 */
export function renderTable(rows, { showProject, showPr }) {
  /** @type {string[]} */
  const headers = [];
  if (showProject) headers.push("PROJECT");
  headers.push("BRANCH", "AGE");
  if (showPr) headers.push("PR");
  headers.push("AGENT", "MUX", "UNMERGED", "PATH");

  /** @type {string[][]} */
  const grid = [headers];
  for (const row of rows) {
    /** @type {string[]} */
    const cells = [];
    if (showProject) cells.push(row.project ?? "");
    cells.push(row.branch, row.age);
    if (showPr) cells.push(row.pr ?? "-");
    cells.push(row.agent, row.mux, row.unmerged, row.path);
    grid.push(cells);
  }

  const colCount = headers.length;
  /** @type {number[]} */
  const widths = new Array(colCount).fill(0);
  for (const cells of grid) {
    for (let i = 0; i < colCount; i++) {
      const w = visibleWidth(cells[i]);
      if (w > widths[i]) widths[i] = w;
    }
  }

  const lines = grid.map((cells) =>
    cells
      .map((cell, i) => {
        const pad = Math.max(0, widths[i] - visibleWidth(cell));
        return cell + " ".repeat(pad + 1);
      })
      .join(" "),
  );

  return `${lines.join("\n")}\n`;
}

/**
 * @param {string} p
 * @returns {string}
 */
function canonOrNormalized(p) {
  try {
    return normalizeGitPath(realpathSync(p));
  } catch {
    return normalizeGitPath(p);
  }
}

/**
 * @param {string | null | undefined} iso
 * @returns {number | null}
 */
function parseIsoUnixSecs(iso) {
  if (typeof iso !== "string" || iso.length === 0) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

/**
 * @param {string} dirPath
 * @returns {Promise<number | null>}
 */
async function readDirCreatedUnixSecs(dirPath) {
  try {
    const info = await stat(dirPath);
    if (typeof info.birthtimeMs === "number" && Number.isFinite(info.birthtimeMs) && info.birthtimeMs > 0) {
      return Math.floor(info.birthtimeMs / 1000);
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * @param {string} projectId
 * @returns {string}
 */
function shortProjectName(projectId) {
  const trimmed = projectId.replace(/\/+$/, "");
  const idx = trimmed.lastIndexOf("/");
  return idx === -1 ? trimmed : trimmed.slice(idx + 1);
}

/**
 * @param {string} cwd
 * @param {string} worktreePath
 * @returns {string}
 */
function formatLocalDisplayPath(cwd, worktreePath) {
  const canonCwd = canonOrNormalized(cwd);
  const canonWt = canonOrNormalized(worktreePath);
  if (canonCwd === canonWt) return "(here)";
  const rel = normalizeGitPath(relative(canonCwd, canonWt));
  return rel.length > 0 ? rel : "(here)";
}

/**
 * @param {Lane | null} lane
 * @returns {string[]}
 */
function sessionRefsFor(lane) {
  if (!lane || lane.headless) return [];
  /** @type {string[]} */
  const refs = [];
  if (typeof lane.session === "string" && lane.session.length > 0) {
    refs.push(lane.session);
  }
  if (Array.isArray(lane.extraWindows)) {
    for (const extra of lane.extraWindows) {
      if (typeof extra === "string" && extra.length > 0 && !refs.includes(extra)) {
        refs.push(extra);
      }
    }
  }
  return refs;
}

/**
 * @param {Map<string, AgentObservation | null> | Record<string, AgentObservation | null>} batchResult
 * @param {string} session
 * @returns {AgentObservation | null}
 */
function readBatchObservation(batchResult, session) {
  if (batchResult instanceof Map) {
    return batchResult.has(session) ? (batchResult.get(session) ?? null) : null;
  }
  if (batchResult && typeof batchResult === "object") {
    return Object.hasOwn(batchResult, session) ? (batchResult[session] ?? null) : null;
  }
  return null;
}

/**
 * @param {Pr[]} prs
 * @returns {Map<string, Pr>}
 */
function indexPrsByBranch(prs) {
  /** @type {Map<string, Pr>} */
  const byBranch = new Map();
  for (const pr of prs) {
    byBranch.set(pr.branch, pr);
  }
  return byBranch;
}

/**
 * @param {Context} context
 * @param {Config} config
 * @param {string} mainRoot
 * @returns {Promise<{ rows: ListRow[], laneForRow: Map<ListRow, Lane | null> }>}
 */
async function collectRepoRows(context, config, mainRoot) {
  const normMainRoot = normalizeGitPath(mainRoot);
  const canonMainRoot = canonOrNormalized(normMainRoot);
  const projectName = basename(normMainRoot);

  /** @type {string | null} */
  let mainBranch = config.main_branch ?? null;
  if (!mainBranch) {
    try {
      mainBranch = await defaultBranch(context.local, normMainRoot);
    } catch {
      mainBranch = null;
    }
  }

  const items = await listLanes(context.local, normMainRoot, { host: "local" });
  /** @type {ListRow[]} */
  const rows = [];
  /** @type {Map<ListRow, Lane | null>} */
  const laneForRow = new Map();

  for (const item of items) {
    if (item.foreign) continue;
    const normWt = normalizeGitPath(item.worktree);
    const isMain = canonOrNormalized(normWt) === canonMainRoot;
    const detached = item.branch === null;
    const branch = item.branch ?? "(detached)";
    const handle = item.lane?.handle ?? basename(normWt);
    const mode = item.lane?.headless ? "window" : (item.lane?.mode ?? "window");

    let hasUncommittedChanges = false;
    try {
      const clean = await isClean(context.local, normWt);
      hasUncommittedChanges =
        clean.staged.length > 0 || clean.unstaged.length > 0 || clean.untracked.length > 0;
    } catch {
      hasUncommittedChanges = true;
    }

    let unmerged = false;
    if (!detached && mainBranch && item.branch !== mainBranch) {
      try {
        unmerged = !(await isMerged(context.local, normMainRoot, {
          branch: /** @type {string} */ (item.branch),
          into: mainBranch,
        }));
      } catch {
        unmerged = false;
      }
    }

    /** @type {number | null} */
    let createdAt = await readDirCreatedUnixSecs(normWt);
    if (createdAt === null && item.lane) {
      createdAt = parseIsoUnixSecs(item.lane.createdAt);
    }

    /** @type {ListRow} */
    const row = {
      project: projectName,
      project_path: normMainRoot,
      handle,
      branch,
      detached,
      path: normWt,
      is_main: isMain,
      mode,
      has_uncommitted_changes: hasUncommittedChanges,
      is_open: false,
      agent_statuses: [],
      created_at: createdAt,
      unmerged,
      homecoming: item.lane?.homecoming ?? null,
      connected: true,
      pr: null,
    };

    rows.push(row);
    laneForRow.set(row, item.lane);
  }

  return { rows, laneForRow };
}

/**
 * @param {Context} context
 * @param {ListRow[]} rows
 * @param {Map<ListRow, Lane | null>} laneForRow
 * @returns {Promise<void>}
 */
async function populateMuxAndStatuses(context, rows, laneForRow) {
  /** @type {Map<Lane["mux"], LaneDriver | null>} */
  const drivers = new Map();

  /** @param {Lane["mux"]} mux */
  const getDriver = async (mux) => {
    if (drivers.has(mux)) return drivers.get(mux) ?? null;
    try {
      const driver = await context.driverFor(mux);
      drivers.set(mux, driver);
      return driver;
    } catch {
      drivers.set(mux, null);
      return null;
    }
  };

  /** @type {Map<LaneDriver, Set<string>>} */
  const refsByDriver = new Map();
  /** @type {Array<{ row: ListRow, lane: Lane, driver: LaneDriver, aliveRefs: string[] }>} */
  const statusTargets = [];

  for (const row of rows) {
    const lane = laneForRow.get(row) ?? null;
    const refs = sessionRefsFor(lane);
    if (!lane || refs.length === 0) {
      if (lane === null && row.remote !== undefined && !row.connected) {
        row.is_open = null;
      } else {
        row.is_open = false;
      }
      continue;
    }

    const driver = await getDriver(lane.mux);
    if (!driver) {
      if (row.remote !== undefined) {
        row.is_open = null;
        row.connected = false;
      } else {
        row.is_open = false;
      }
      continue;
    }

    /** @type {string[]} */
    const aliveRefs = [];
    let queryFailed = false;
    for (const ref of refs) {
      try {
        if (await driver.alive(ref)) {
          aliveRefs.push(ref);
        }
      } catch {
        queryFailed = true;
      }
    }

    if (aliveRefs.length > 0) {
      row.is_open = true;
      row.connected = true;
      statusTargets.push({ row, lane, driver, aliveRefs });
      let set = refsByDriver.get(driver);
      if (!set) {
        set = new Set();
        refsByDriver.set(driver, set);
      }
      for (const ref of aliveRefs) set.add(ref);
    } else if (queryFailed && row.remote !== undefined) {
      row.is_open = null;
      row.connected = false;
    } else {
      row.is_open = false;
    }
  }

  /** @type {Map<LaneDriver, Map<string, AgentObservation | null>>} */
  const observationsByDriver = new Map();

  for (const [driver, refSet] of refsByDriver) {
    const sessionList = [...refSet];
    /** @type {Map<string, AgentObservation | null>} */
    const obsMap = new Map();
    if (typeof driver.statusMany === "function") {
      try {
        const batch = await driver.statusMany(sessionList);
        for (const ref of sessionList) {
          obsMap.set(ref, readBatchObservation(batch, ref));
        }
      } catch {
        for (const ref of sessionList) obsMap.set(ref, null);
      }
    } else {
      for (const ref of sessionList) {
        try {
          obsMap.set(ref, await driver.status(ref));
        } catch {
          obsMap.set(ref, null);
        }
      }
    }
    observationsByDriver.set(driver, obsMap);
  }

  const now = context.now();
  for (const target of statusTargets) {
    const obsMap = observationsByDriver.get(target.driver);
    /** @type {string[]} */
    const statuses = [];
    for (const ref of target.aliveRefs) {
      const obs = obsMap?.get(ref) ?? null;
      if (obs === null) continue;
      const mapped = laneStatus(obs, target.lane.launch, now);
      if (mapped !== null) {
        statuses.push(mapped);
      }
    }
    target.row.agent_statuses = statuses;
  }
}

/**
 * Populate `has_uncommitted_changes` and `unmerged` for reachable remote rows
 * and report dirty files outside homecoming.
 *
 * @param {Context} context
 * @param {ListRow[]} rows
 * @param {Map<ListRow, Lane | null>} laneForRow
 * @returns {Promise<void>}
 */
async function populateRemoteGitStatus(context, rows, laneForRow) {
  /** @type {Map<string, import("../types.mjs").Io | null>} */
  const hostIos = new Map();

  /**
   * @param {string} host
   * @param {Lane["mux"]} mux
   * @returns {Promise<import("../types.mjs").Io | null>}
   */
  const getHostIo = async (host, mux) => {
    const key = `${host}\0${mux}`;
    if (hostIos.has(key)) return hostIos.get(key) ?? null;
    try {
      const io = await context.ioFor(host, mux);
      hostIos.set(key, io);
      return io;
    } catch {
      hostIos.set(key, null);
      return null;
    }
  };

  for (const row of rows) {
    const lane = laneForRow.get(row) ?? null;
    if (row.remote === undefined || !row.connected || !lane) {
      continue;
    }

    const hostIo = await getHostIo(lane.host, lane.mux);
    row.unmerged = true;
    if (!hostIo) continue;

    const projectConfig = await context.config({ cwd: row.project_path || context.dirs.config });
    const candidates = { base: lane.base, mainBranch: projectConfig.main_branch };
    const headMerged = await isHostLaneMerged(hostIo, lane.worktree, { ...candidates, tip: "HEAD" });
    if (headMerged) {
      const checkedOutBranch = await currentBranch(hostIo, lane.worktree).catch(() => null);
      row.unmerged = checkedOutBranch !== lane.branch && !(await isHostLaneMerged(hostIo, lane.worktree, {
        ...candidates, tip: `refs/heads/${lane.branch}`,
      }));
    }

    if (lane.homecoming) continue;
    try {
      const clean = await isClean(hostIo, lane.worktree);
      row.has_uncommitted_changes =
        clean.staged.length > 0 || clean.unstaged.length > 0 || clean.untracked.length > 0;
    } catch {
      row.has_uncommitted_changes = false;
    }
  }
}

/** @type {Command} */
export const command = {
  name: "list",
  aliases: ["ls"],
  summary: "List lanes and worktrees for the current repository.",
  flags: [
    {
      long: "pr",
      summary: "Show PR status column for each local worktree.",
    },
    {
      long: "json",
      summary: "Output worktree and remote lane entries as a JSON array.",
    },
    {
      long: "all",
      summary: "List worktrees across all repositories with tracked lanes and all remote lanes.",
    },
  ],
  positionals: [{ name: "filter", required: false, variadic: true }],
  subcommands: [],
  async run(context, args) {
    const showPr = Boolean(args.pr);
    const json = Boolean(args.json);
    const all = Boolean(args.all);
    const filter = Array.isArray(args.filter)
      ? args.filter.filter((x) => typeof x === "string")
      : [];

    /** @type {ListRow[]} */
    const rows = [];
    /** @type {Map<ListRow, Lane | null>} */
    const laneForRow = new Map();
    /** @type {Map<string, string>} */
    const projectIdToMainRoot = new Map();
    /** @type {Lane[]} */
    let remoteLanes = [];

    if (!all) {
      const mainRoot = await mainWorktreeRoot(context.local, context.cwd);
      const config = await context.config();
      const projectId = await projectOf(context.local, mainRoot);
      projectIdToMainRoot.set(projectId, normalizeGitPath(mainRoot));

      const repoData = await collectRepoRows(context, config, mainRoot);
      rows.push(...repoData.rows);
      for (const [r, l] of repoData.laneForRow) laneForRow.set(r, l);

      const allRes = await allLanes(context, { project: projectId, pulled: true });
      remoteLanes = allRes.lanes.filter((lane) => lane.host !== "local");

      return await finishList(
        context,
        config,
        rows,
        remoteLanes,
        allRes.unreachable,
        laneForRow,
        projectIdToMainRoot,
        { showPr, json, all, filter, projectId },
      );
    }

    const displayConfig = await context.config();
    const allRes = await allLanes(context, { pulled: true });

    /** @type {Map<string, string>} */
    const localRoots = new Map();
    try {
      const cwdGitDir = await probeGitDir(context.local, context.cwd);
      if (cwdGitDir) {
        const cwdMain = normalizeGitPath(await mainWorktreeRoot(context.local, context.cwd));
        const cwdProjectId = await projectOf(context.local, cwdMain);
        if (!projectIdToMainRoot.has(cwdProjectId)) {
          projectIdToMainRoot.set(cwdProjectId, cwdMain);
        }
      }
    } catch {}
    for (const pointer of await listPointers(context)) {
      if (pointer.controllerRoot && !projectIdToMainRoot.has(pointer.project)) {
        projectIdToMainRoot.set(pointer.project, pointer.controllerRoot);
      }
    }
    for (const lane of allRes.lanes) {
      if (lane.host !== "local") continue;
      try {
        const laneMain = await mainWorktreeRoot(context.local, lane.worktree);
        const key = canonOrNormalized(laneMain);
        if (!localRoots.has(key)) {
          localRoots.set(key, normalizeGitPath(laneMain));
        }
      } catch {}
    }

    for (const mainRoot of localRoots.values()) {
      try {
        const projectId = await projectOf(context.local, mainRoot);
        if (!projectIdToMainRoot.has(projectId)) {
          projectIdToMainRoot.set(projectId, mainRoot);
        }
      } catch {}
      let repoConfig = displayConfig;
      try {
        repoConfig = await context.config(/** @type {any} */ ({ cwd: mainRoot }));
      } catch (err) {
        if (err instanceof LaneError) throw err;
        repoConfig = displayConfig;
      }
      const repoData = await collectRepoRows(context, repoConfig, mainRoot);
      rows.push(...repoData.rows);
      for (const [r, l] of repoData.laneForRow) laneForRow.set(r, l);
    }

    remoteLanes = allRes.lanes.filter((lane) => lane.host !== "local");

    return await finishList(
      context,
      displayConfig,
      rows,
      remoteLanes,
      allRes.unreachable,
      laneForRow,
      projectIdToMainRoot,
      { showPr, json, all, filter, projectId: null },
    );
  },
};

/**
 * @param {Context} context
 * @param {Config} config
 * @param {ListRow[]} localRows
 * @param {Lane[]} remoteLanes
 * @param {string[]} unreachable
 * @param {Map<ListRow, Lane | null>} laneForRow
 * @param {Map<string, string>} projectIdToMainRoot
 * @param {{ showPr: boolean, json: boolean, all: boolean, filter: string[], projectId: string | null }} opts
 * @returns {Promise<number>}
 */
async function finishList(
  context,
  config,
  localRows,
  remoteLanes,
  unreachable,
  laneForRow,
  projectIdToMainRoot,
  opts,
) {
  /** @type {ListRow[]} */
  const remoteRows = [];
  /** @type {Set<string>} */
  const seenRemoteKeys = new Set();

  for (const lane of remoteLanes) {
    const normWt = normalizeGitPath(lane.worktree);
    seenRemoteKeys.add(`${lane.host}\0${normWt}`);
    const controllerRoot = projectIdToMainRoot.get(lane.project) ?? "";
    const projectName = controllerRoot
      ? basename(controllerRoot)
      : shortProjectName(lane.project);

    /** @type {ListRow} */
    const row = {
      project: projectName,
      project_path: controllerRoot,
      handle: lane.handle,
      branch: lane.branch,
      detached: false,
      path: normWt,
      is_main: false,
      mode: "session",
      has_uncommitted_changes: false,
      is_open: false,
      agent_statuses: [],
      created_at: parseIsoUnixSecs(lane.createdAt),
      remote: lane.host,
      unmerged: false,
      homecoming: lane.homecoming ?? null,
      connected: true,
      pr: null,
    };
    remoteRows.push(row);
    laneForRow.set(row, lane);
  }

  if (Array.isArray(unreachable) && unreachable.length > 0) {
    const unreachableHosts = new Set(unreachable);
    const pointers = await listPointers(context);
    for (const pointer of pointers) {
      if (pointer.forgotten) continue;
      if (pointer.host === "local") continue;
      if (!unreachableHosts.has(pointer.host)) continue;
      if (!opts.all && opts.projectId && pointer.project !== opts.projectId) continue;

      const normWt = normalizeGitPath(pointer.worktree);
      const key = `${pointer.host}\0${normWt}`;
      if (seenRemoteKeys.has(key)) continue;
      seenRemoteKeys.add(key);

      const controllerRoot = projectIdToMainRoot.get(pointer.project) ?? "";
      const projectName = controllerRoot
        ? basename(controllerRoot)
        : shortProjectName(pointer.project);
      const rawBranch = /** @type {{ branch?: unknown }} */ (pointer).branch;
      const branch =
        typeof rawBranch === "string" && rawBranch.length > 0 ? rawBranch : pointer.handle;

      /** @type {ListRow} */
      const row = {
        project: projectName,
        project_path: controllerRoot,
        handle: pointer.handle,
        branch,
        detached: false,
        path: normWt,
        is_main: false,
        mode: "session",
        has_uncommitted_changes: false,
        is_open: null,
        agent_statuses: [],
        created_at: null,
        remote: pointer.host,
        unmerged: true,
        homecoming: null,
        connected: false,
        pr: null,
      };
      remoteRows.push(row);
      laneForRow.set(row, null);
    }
  }

  /** @type {Map<string, ListRow[]>} */
  const localByRepo = new Map();
  for (const row of localRows) {
    let group = localByRepo.get(row.project_path);
    if (!group) {
      group = [];
      localByRepo.set(row.project_path, group);
    }
    group.push(row);
  }
  /** @type {ListRow[]} */
  const filteredLocal = [];
  for (const repoRows of localByRepo.values()) {
    filteredLocal.push(...filterLocalRows(repoRows, opts.filter));
  }
  const filteredRemote =
    opts.filter.length === 0
      ? remoteRows
      : remoteRows.filter((row) =>
          opts.filter.some((tok) => tok === row.handle || tok === row.branch),
        );
  const filtered = [...filteredLocal, ...filteredRemote];

  if (filtered.length === 0) {
    context.stdout.write(opts.json ? "[]\n" : "No worktrees found\n");
    return 0;
  }

  await populateMuxAndStatuses(context, filtered, laneForRow);
  await populateRemoteGitStatus(context, filtered, laneForRow);

  if (opts.showPr && !opts.json) {
    /** @type {Set<string>} */
    const repoRoots = new Set();
    for (const row of filtered) {
      if (row.remote === undefined && row.project_path) {
        repoRoots.add(row.project_path);
      }
    }
    /** @type {Map<string, Map<string, Pr>>} */
    const prsByRepo = new Map();
    for (const repoRoot of repoRoots) {
      try {
        const prs = await listPrs(context.local, { cwd: repoRoot });
        prsByRepo.set(repoRoot, indexPrsByBranch(prs));
      } catch (err) {
        if (err instanceof LaneError) {
          prsByRepo.set(repoRoot, new Map());
        } else {
          throw err;
        }
      }
    }
    for (const row of filtered) {
      if (row.remote !== undefined || row.detached) continue;
      const byBranch = prsByRepo.get(row.project_path);
      row.pr = byBranch?.get(row.branch) ?? null;
    }
  }

  if (opts.json) {
    const entries = filtered.map((row) => {
      /** @type {Record<string, unknown>} */
      const entry = {
        project: row.project,
        project_path: row.project_path,
        handle: row.handle,
        branch: row.branch,
        path: row.path,
        is_main: row.is_main,
        mode: row.mode,
        has_uncommitted_changes: row.has_uncommitted_changes,
        is_open: row.is_open,
        agent_statuses: row.agent_statuses,
        created_at: row.created_at,
      };
      if (row.remote !== undefined) {
        entry.remote = row.remote;
      }
      return entry;
    });
    context.stdout.write(`${JSON.stringify(entries)}\n`);
    return 0;
  }

  const nowSecs = Math.floor(context.now().getTime() / 1000);
  const useIcons = Boolean(/** @type {{ isTTY?: boolean }} */ (context.stdout)?.isTTY);

  const tableRows = filtered.map((row) => {
    const age =
      row.is_main || row.created_at === null
        ? "-"
        : formatCompactAge(Math.max(0, nowSecs - row.created_at));
    const mux = row.is_open === null ? "?" : row.is_open ? "✓" : "-";
    const unmerged = row.unmerged ? "●" : "-";
    let displayPath;
    if (row.remote !== undefined) {
      const place = formatRemotePlace(row.homecoming, row.connected);
      displayPath = place ? `remote:${row.remote} (${place})` : `remote:${row.remote}`;
    } else {
      displayPath = formatLocalDisplayPath(context.cwd, row.path);
    }

    return {
      project: row.project,
      branch: row.branch,
      age,
      pr: row.remote !== undefined ? "-" : formatPrStatus(row.pr, Boolean(config.nerdfont)),
      agent: formatAgentStatus(row.agent_statuses, config, useIcons),
      mux,
      unmerged,
      path: displayPath,
    };
  });

  context.stdout.write(renderTable(tableRows, { showProject: opts.all, showPr: opts.showPr }));
  return 0;
}
