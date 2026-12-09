import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { resolveAgent } from "../agents.mjs";
import { briefFlags, loadBrief } from "../brief.mjs";
import { UsageError } from "../cli.mjs";
import { selectDriver } from "../drivers/select.mjs";
import { EXIT, LaneError } from "../errors.mjs";
import { syncFiles, symlinkClaudeLocalMd } from "../files.mjs";
import {
  defaultBranch,
  inspectPath,
  mainWorktreeRoot,
  normalizeGitPath,
  resolveGitRelative,
} from "../git.mjs";
import { runHooks } from "../hooks.mjs";
import {
  deriveHandle,
  findTarget,
  projectOf,
  resolveNameFromPath,
  sessionName,
  validateParentSession,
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
import { preapprove } from "../trust.mjs";

/**
 * @typedef {import("../types.mjs").Config} Config
 * @typedef {import("../types.mjs").Context} Context
 * @typedef {import("../types.mjs").Io} Io
 * @typedef {import("../types.mjs").Lane} Lane
 * @typedef {import("../types.mjs").LaneDriver} LaneDriver
 * @typedef {import("../types.mjs").SessionLayout} SessionLayout
 * @typedef {import("../types.mjs").Target} Target
 */

/**
 * @typedef {Readonly<{
 *   names: readonly string[],
 *   background: boolean,
 *   runHooks: boolean,
 *   forceFiles: boolean,
 *   newWindow: boolean,
 *   modeOverride: "window" | "session" | null,
 *   targetName: string | null,
 *   parentSession: string | null,
 *   continueSession: boolean,
 *   promptText: string | undefined,
 *   promptFile: string | undefined,
 *   promptEditor: boolean,
 *   hasPrompt: boolean,
 *   promptFileOnly: boolean,
 *   configOverride: string | undefined,
 *   muxOverride: string | undefined,
 * }>} OpenRequest
 */

/** @type {readonly Readonly<{ option: string, active: (req: OpenRequest) => boolean }>[]} */
const REMOTE_UNSUPPORTED_CHECKS = Object.freeze([
  Object.freeze({ option: "Prompt arguments (-p, -P, -e)", active: (r) => r.hasPrompt }),
  Object.freeze({ option: "--continue", active: (r) => r.continueSession }),
  Object.freeze({ option: "--new", active: (r) => r.newWindow }),
  Object.freeze({ option: "--run-hooks", active: (r) => r.runHooks }),
  Object.freeze({ option: "--force-files", active: (r) => r.forceFiles }),
  Object.freeze({ option: "--target-name", active: (r) => r.targetName !== null }),
  Object.freeze({ option: "--parent-session", active: (r) => r.parentSession !== null }),
]);

/**
 * @param {Record<string, unknown>} args
 * @returns {OpenRequest}
 */
function parseOpenInput(args) {
  const flags = /** @type {Record<string, unknown>} */ (args.flags ?? {});
  const positionals = /** @type {Record<string, unknown>} */ (args.positionals ?? {});

  const rawMode = typeof flags.mode === "string" ? flags.mode : undefined;
  const sessionFlag = Boolean(flags.session);
  if (rawMode !== undefined && sessionFlag) {
    throw new UsageError('flags "--mode" and "--session" cannot be used together');
  }
  if (rawMode !== undefined && rawMode !== "window" && rawMode !== "session") {
    throw new UsageError(`invalid value "${rawMode}" for "--mode": expected "window" or "session"`);
  }
  /** @type {"window" | "session" | null} */
  const modeOverride = sessionFlag ? "session" : (rawMode ?? null);

  const promptText = typeof flags.prompt === "string" ? flags.prompt : undefined;
  const promptFile = typeof flags["prompt-file"] === "string" ? flags["prompt-file"] : undefined;
  const promptEditor = Boolean(flags["prompt-editor"]);
  const promptCount =
    Number(promptText !== undefined) + Number(promptFile !== undefined) + Number(promptEditor);
  if (promptCount > 1) {
    throw new UsageError(
      "cannot specify more than one of --prompt, --prompt-file, and --prompt-editor",
    );
  }
  const hasPrompt = promptCount === 1;

  const newWindow = Boolean(flags.new);
  const names = Array.isArray(positionals.names)
    ? positionals.names.map((item) => String(item))
    : [];
  if (names.length === 0 && !newWindow) {
    throw new UsageError(
      "missing required argument <names> (or pass --new to open the current worktree)",
    );
  }

  if (names.length > 1 && hasPrompt) {
    throw new LaneError(
      "error",
      "Prompt arguments (-p, -P, -e) cannot be used when opening multiple worktrees",
    );
  }

  const rawTargetName =
    typeof flags["target-name"] === "string" ? flags["target-name"] : undefined;
  const rawParentSession =
    typeof flags["parent-session"] === "string" ? flags["parent-session"] : undefined;
  if (names.length > 1 && (rawTargetName !== undefined || rawParentSession !== undefined)) {
    throw new LaneError(
      "error",
      "--target-name and --parent-session cannot be used when opening multiple worktrees",
    );
  }

  const targetName =
    rawTargetName !== undefined ? deriveHandle("", { name: rawTargetName }) : null;
  const parentSession =
    rawParentSession !== undefined ? validateParentSession(rawParentSession) : null;

  if (newWindow && modeOverride === "session") {
    throw new LaneError(
      "error",
      "--new is not supported in session mode. Each worktree can only have one session.",
    );
  }

  return Object.freeze({
    names: Object.freeze(names),
    background: Boolean(flags.background),
    runHooks: Boolean(flags["run-hooks"]),
    forceFiles: Boolean(flags["force-files"]),
    newWindow,
    modeOverride,
    targetName,
    parentSession,
    continueSession: Boolean(flags.continue),
    promptText,
    promptFile,
    promptEditor,
    hasPrompt,
    promptFileOnly: Boolean(flags["prompt-file-only"]),
    configOverride: typeof flags.config === "string" ? flags.config : undefined,
    muxOverride: typeof flags.mux === "string" ? flags.mux : undefined,
  });
}

/**
 * @param {Lane["mux"]} id
 * @returns {string}
 */
function muxLabel(id) {
  return id === "rex" ? "Rex" : id;
}

/**
 * @param {OpenRequest} request
 * @param {Lane} lane
 */
function checkRemoteFlags(request, lane) {
  for (const check of REMOTE_UNSUPPORTED_CHECKS) {
    if (check.active(request)) {
      throw new LaneError(
        "error",
        `${check.option} cannot be used with remote workspace '${lane.handle}' on '${lane.host}'`,
      );
    }
  }
}

/**
 * @param {OpenRequest} request
 * @param {Lane | null} lane
 * @param {Config} config
 * @returns {"window" | "session"}
 */
function resolveMode(request, lane, config) {
  return request.modeOverride ?? lane?.mode ?? config.layout.mode;
}

/**
 * @param {Config} config
 * @param {"window" | "session"} mode
 * @param {{
 *   promptFileOnly: boolean,
 *   remote: boolean,
 *   modeOverride: "window" | "session" | null,
 *   parentSession: string | null,
 *   storedSessionMode: boolean,
 * }} opts
 * @returns {SessionLayout}
 */
function buildSessionLayout(config, mode, opts) {
  const clearGrouping =
    opts.remote ||
    opts.modeOverride !== null ||
    opts.parentSession !== null ||
    opts.storedSessionMode ||
    config.layout.fromWindowsKey;

  return {
    ...config.layout,
    mode,
    promptFileOnly: Boolean(opts.promptFileOnly || config.layout.promptFileOnly),
    sessionGrouping: clearGrouping ? "none" : config.layout.sessionGrouping,
  };
}

/**
 * @param {SessionLayout} layout
 */
function validateLayoutForOpen(layout) {
  const effectiveMode = layout.sessionGrouping === "source_tab" ? "window" : layout.mode;
  const rawWindows = Array.isArray(layout.windows) ? layout.windows : [];
  if (layout.fromWindowsKey) {
    if (effectiveMode !== "session") {
      throw new LaneError(
        "error",
        "'windows' configuration requires 'mode: session'. Add 'mode: session' to your config.",
      );
    }
    validateWindowsConfig(rawWindows);
    return;
  }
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

/**
 * @param {{
 *   existingLane: Lane | null,
 *   target: Target,
 *   handle: string,
 *   project: string,
 *   base: string,
 *   agent: string | null,
 *   mux: Lane["mux"],
 *   mode: "window" | "session",
 *   persistedTarget: string | null,
 *   parentSession: string | null,
 *   session: string,
 *   launch: Lane["launch"],
 *   epoch: string | null,
 *   appendExtraWindow: boolean,
 *   existingSessionRef: string | null,
 *   resetExtraWindows: boolean,
 *   createdAt: string,
 * }} params
 * @returns {Lane}
 */
function buildUpdatedLane(params) {
  const {
    existingLane,
    target,
    handle,
    project,
    base,
    agent,
    mux,
    mode,
    persistedTarget,
    parentSession,
    session,
    launch,
    epoch,
    appendExtraWindow,
    existingSessionRef,
    resetExtraWindows,
    createdAt,
  } = params;

  if (existingLane === null) {
    const keepPreExistingPrimary = appendExtraWindow && existingSessionRef !== null;
    return {
      handle,
      project,
      host: target.host,
      mux,
      worktree: normalizeGitPath(target.worktree),
      branch: target.branch ?? "HEAD",
      base,
      agent,
      session: keepPreExistingPrimary ? existingSessionRef : session,
      launch: keepPreExistingPrimary ? null : launch,
      epoch,
      extraWindows: keepPreExistingPrimary ? [session] : [],
      mode,
      target: persistedTarget,
      parentSession,
      headless: false,
      homecoming: null,
      createdAt,
    };
  }

  if (appendExtraWindow) {
    const prevExtras = Array.isArray(existingLane.extraWindows) ? existingLane.extraWindows : [];
    const extraWindows = prevExtras.includes(session) ? [...prevExtras] : [...prevExtras, session];
    return {
      ...existingLane,
      mux,
      mode,
      parentSession,
      headless: false,
      extraWindows,
    };
  }

  return {
    ...existingLane,
    agent: existingLane.agent ?? agent,
    mux,
    session,
    launch,
    epoch,
    extraWindows: resetExtraWindows
      ? []
      : Array.isArray(existingLane.extraWindows)
        ? [...existingLane.extraWindows]
        : [],
    mode,
    target: persistedTarget,
    parentSession,
    headless: false,
  };
}

/**
 * @param {string} a
 * @param {string} b
 * @returns {Promise<boolean>}
 */
async function sameLocalPath(a, b) {
  const normA = normalizeGitPath(resolve(a));
  const normB = normalizeGitPath(resolve(b));
  if (normA === normB) return true;
  const canonA = await realpath(a)
    .then(normalizeGitPath)
    .catch(() => normA);
  const canonB = await realpath(b)
    .then(normalizeGitPath)
    .catch(() => normB);
  return canonA === canonB;
}

/**
 * @param {Io} io
 * @param {string} worktree
 * @param {string | null} branch
 * @param {Config} config
 * @returns {Promise<string>}
 */
async function resolveUntrackedBase(io, worktree, branch, config) {
  if (config.main_branch) return config.main_branch;
  try {
    return await defaultBranch(io, worktree);
  } catch {
    return branch ?? "HEAD";
  }
}

/**
 * @param {LaneDriver} driver
 * @param {string | null} muxHost
 * @param {string} prefix
 * @param {string} baseTargetName
 * @returns {Promise<string>}
 */
async function findUnusedWindowName(driver, muxHost, prefix, baseTargetName) {
  for (let suffix = 2; ; suffix++) {
    const candidate = `${baseTargetName}-${suffix}`;
    const existing = await driver.find(muxHost, sessionName(prefix, candidate));
    if (existing === null) {
      return candidate;
    }
  }
}

/**
 * @param {Lane} lane
 * @returns {string[]}
 */
function managedSessionRefs(lane) {
  /** @type {string[]} */
  const refs = [];
  if (lane.session) refs.push(lane.session);
  if (Array.isArray(lane.extraWindows)) {
    for (const extra of lane.extraWindows) {
      if (extra && !refs.includes(extra)) refs.push(extra);
    }
  }
  return refs;
}

/**
 * @param {LaneDriver} driver
 * @param {string[]} refs
 */
async function closeManagedSessions(driver, refs) {
  for (const ref of refs) {
    if (await driver.alive(ref)) {
      await driver.close(ref);
    }
  }
}

/**
 * @param {Context} context
 * @param {string} host
 * @param {Lane} lane
 * @param {string[]} refs
 */
async function closePriorMuxSessions(context, host, lane, refs) {
  try {
    const priorDriver = await context.driverFor(lane.mux);
    const priorMuxHost = await context.hostName(host, lane.mux);
    const available = await priorDriver.available(priorMuxHost);
    if (!available) {
      context.stderr.write(
        `warning: could not close previous ${lane.mux} session(s): driver is unavailable\n`,
      );
      return;
    }
    await closeManagedSessions(priorDriver, refs);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    context.stderr.write(
      `warning: could not close previous ${lane.mux} session(s): ${detail}\n`,
    );
  }
}

/**
 * @param {Lane} lane
 * @param {{
 *   session: string,
 *   mode: "window" | "session",
 *   target: string | null,
 *   parentSession: string | null,
 *   mux: Lane["mux"],
 * }} desired
 * @returns {boolean}
 */
function laneMetadataChanged(lane, desired) {
  return (
    lane.session !== desired.session ||
    lane.mode !== desired.mode ||
    (lane.target ?? null) !== desired.target ||
    (lane.parentSession ?? null) !== desired.parentSession ||
    lane.mux !== desired.mux ||
    lane.headless !== false
  );
}

/**
 * @param {{
 *   context: Context,
 *   rawName: string | null,
 *   target: Target,
 *   request: OpenRequest,
 *   config: Config,
 *   briefText: string | null,
 * }} params
 */
async function openOneTarget({ context, rawName, target, request, config, briefText }) {
  const existingLane = target.lane;
  const isRemote = target.host !== "local";

  const driver =
    request.muxOverride !== undefined || existingLane === null
      ? await selectDriver(context, { mux: request.muxOverride, host: target.host })
      : await context.driverFor(existingLane.mux);
  const io = await context.ioFor(target.host, driver.id);
  const muxHost = await context.hostName(target.host, driver.id);

  const mode = resolveMode(request, existingLane, config);
  if (request.parentSession !== null && mode === "session") {
    throw new LaneError("error", "--parent-session requires window mode");
  }

  const effectiveParentSession =
    mode === "session" ? null : (request.parentSession ?? existingLane?.parentSession ?? null);
  const storedSessionMode =
    existingLane !== null && !existingLane.headless && existingLane.mode === "session";
  const layout = buildSessionLayout(config, mode, {
    promptFileOnly: request.promptFileOnly,
    remote: isRemote,
    modeOverride: request.modeOverride,
    parentSession: effectiveParentSession,
    storedSessionMode,
  });
  const effectiveMode = layout.sessionGrouping === "source_tab" ? "window" : layout.mode;

  const baseHandle = existingLane
    ? existingLane.handle
    : (resolveNameFromPath(target.worktree) ??
      (target.branch ? deriveHandle(target.branch) : "worktree"));
  const displayName = rawName ?? baseHandle;
  const persistedTarget = request.targetName ?? existingLane?.target ?? null;
  const openTargetName = persistedTarget ?? baseHandle;
  const prefix = layout.windowPrefix ?? "";

  const sameMux = existingLane === null || existingLane.mux === driver.id;
  const modeChanged =
    existingLane !== null && !existingLane.headless && existingLane.mode !== effectiveMode;

  /** @type {string | null} */
  let explicitFoundRef = null;
  let explicitMatchesExtra = false;
  if (request.targetName !== null) {
    explicitFoundRef = await driver.find(muxHost, sessionName(prefix, request.targetName));
    if (explicitFoundRef !== null) {
      const matchesPrimary =
        existingLane !== null &&
        !existingLane.headless &&
        sameMux &&
        explicitFoundRef === existingLane.session;
      const matchesExtra =
        existingLane !== null &&
        !existingLane.headless &&
        sameMux &&
        Array.isArray(existingLane.extraWindows) &&
        existingLane.extraWindows.includes(explicitFoundRef);
      if (!matchesPrimary && !matchesExtra) {
        const fullName = sessionName(prefix, request.targetName);
        throw new LaneError(
          "error",
          `A ${muxLabel(driver.id)} ${effectiveMode} named '${fullName}' already exists. Use a different target name.`,
        );
      }
      explicitMatchesExtra = matchesExtra && !matchesPrimary;
    }
  }

  /** @type {string | null} */
  let existingSessionRef = null;
  let primaryAlive = false;
  let focusedExtraWindow = false;
  if (!modeChanged && !(existingLane?.headless)) {
    if (existingLane !== null && sameMux && existingLane.session) {
      primaryAlive = await driver.alive(existingLane.session);
    }
    if (explicitMatchesExtra) {
      existingSessionRef = explicitFoundRef;
      focusedExtraWindow = true;
    } else if (request.targetName !== null && request.targetName !== (existingLane?.target ?? null)) {
      existingSessionRef = explicitFoundRef;
    } else if (existingLane !== null) {
      if (primaryAlive) {
        existingSessionRef = existingLane.session;
      }
    } else {
      existingSessionRef = await driver.find(muxHost, sessionName(prefix, openTargetName));
    }
  }

  const targetExists = existingSessionRef !== null;

  if (targetExists && !request.newWindow) {
    if (!request.background) {
      await driver.focus(existingSessionRef);
    }

    if (existingLane === null) {
      const project = await projectOf(io, target.worktree);
      const base = await resolveUntrackedBase(io, target.worktree, target.branch, config);
      const epoch = await driver.epoch(muxHost);
      const createdLane = buildUpdatedLane({
        existingLane: null,
        target,
        handle: baseHandle,
        project,
        base,
        agent: config.agent ?? null,
        mux: driver.id,
        mode: effectiveMode,
        persistedTarget,
        parentSession: effectiveParentSession,
        session: existingSessionRef,
        launch: null,
        epoch,
        appendExtraWindow: false,
        existingSessionRef: null,
        resetExtraWindows: false,
        createdAt: context.now().toISOString(),
      });
      await writeLane(io, createdLane);
      await writePointer(context, createdLane);
    } else {
      const nextSession = focusedExtraWindow ? existingLane.session : existingSessionRef;
      const nextTarget = focusedExtraWindow ? (existingLane.target ?? null) : persistedTarget;
      if (
        laneMetadataChanged(existingLane, {
          session: nextSession,
          mode: effectiveMode,
          target: nextTarget,
          parentSession: effectiveParentSession,
          mux: driver.id,
        })
      ) {
        const updatedLane = {
          ...existingLane,
          session: nextSession,
          mode: effectiveMode,
          target: nextTarget,
          parentSession: effectiveParentSession,
          mux: driver.id,
          headless: false,
        };
        await writeLane(io, updatedLane);
        await writePointer(context, updatedLane);
      }
    }

    const label = muxLabel(driver.id);
    if (isRemote) {
      const action = request.background ? "Kept existing" : "Switched to";
      context.stdout.write(`✓ ${action} remote workspace '${baseHandle}' on ${label}\n`);
    } else {
      const action = request.background ? "Kept existing" : "Switched to existing";
      context.stdout.write(
        `✓ ${action} ${label} ${effectiveMode} for '${displayName}'\n  Worktree: ${target.worktree}\n`,
      );
    }
    return;
  }

  if (request.newWindow && effectiveMode === "session") {
    throw new LaneError(
      "error",
      "--new is not supported in session mode. Each worktree can only have one session.",
    );
  }

  validateLayoutForOpen(layout);

  const agentName = existingLane?.agent ?? config.agent ?? null;
  const agentOpts = { resume: request.continueSession, env: context.env };
  const agentLaunch =
    agentName !== null && agentName.length > 0
      ? resolveAgent(config.agents, agentName, agentOpts)
      : null;

  const rawWindows = Array.isArray(layout.windows) ? layout.windows : [];
  const normalizedWindows = rawWindows.length === 0 ? [{ name: null, panes: [] }] : rawWindows;
  const resolvedWindows = normalizedWindows.map((win) =>
    resolvePaneConfiguration(win.panes ?? [], agentLaunch),
  );
  const classifiedWindows = resolvedWindows.map((panes) =>
    panes.map((pane) => classifyPaneCommand(pane.command, agentLaunch, config.agents, agentOpts)),
  );
  if (briefText !== null && !layout.promptFileOnly) {
    validatePromptConsumption(classifiedWindows, resolvedWindows.flat(), agentLaunch, true);
  }

  const windowNameToOpen =
    request.newWindow && targetExists
      ? await findUnusedWindowName(driver, muxHost, prefix, openTargetName)
      : openTargetName;

  const mainRoot = await mainWorktreeRoot(io, target.worktree);
  let effectiveWorkingDir = target.worktree;
  const relDir = config.location?.relDir ?? "";
  if (relDir.length > 0) {
    const candidate = resolveGitRelative(target.worktree, relDir);
    const kind = await inspectPath(io, candidate);
    if (kind === "empty" || kind === "nonempty") {
      effectiveWorkingDir = candidate;
    }
  }

  const hasHooks = request.runHooks && config.hooks.post_create.length > 0;
  if (request.newWindow && hasHooks) {
    context.stdout.write("Running setup commands...\n");
  }

  if (request.forceFiles) {
    const fileOpsSource = relDir.length > 0 ? resolveGitRelative(mainRoot, relDir) : mainRoot;
    if (!(await sameLocalPath(fileOpsSource, mainRoot))) {
      await symlinkClaudeLocalMd(io, { from: mainRoot, to: effectiveWorkingDir });
    }
    await syncFiles(io, {
      from: fileOpsSource,
      to: effectiveWorkingDir,
      copy: config.files.copy,
      symlink: config.files.symlink,
    });
  }

  let hooksRun = 0;
  if (hasHooks) {
    await runHooks(io, {
      hooks: config.hooks.post_create,
      vars: {
        kind: "post_create",
        handle: baseHandle,
        worktreePath: target.worktree,
        projectRoot: mainRoot,
        configDir: effectiveWorkingDir,
      },
      cwd: effectiveWorkingDir,
      shell: config.hooks.shell,
      remote: isRemote,
    });
    hooksRun = config.hooks.post_create.length;
  }

  if (agentLaunch !== null) {
    const trustWarnings = await preapprove(io, {
      kind: agentLaunch.kind,
      repo: mainRoot,
      worktree: target.worktree,
      workingDir: effectiveWorkingDir,
      env: isRemote ? { ...agentLaunch.env } : { ...context.env, ...agentLaunch.env },
    });
    for (const warning of trustWarnings) {
      context.stderr.write(`warning: ${warning}\n`);
    }
  }

  const project = existingLane ? existingLane.project : await projectOf(io, target.worktree);
  const base = existingLane
    ? existingLane.base
    : await resolveUntrackedBase(io, target.worktree, target.branch, config);

  const replaceManagedSessions =
    existingLane !== null && !existingLane.headless && (modeChanged || !sameMux);
  const priorRefs = replaceManagedSessions ? managedSessionRefs(existingLane) : [];
  if (priorRefs.length > 0) {
    if (sameMux) {
      await closeManagedSessions(driver, priorRefs);
    } else {
      await closePriorMuxSessions(context, target.host, existingLane, priorRefs);
    }
  }

  let epoch = await driver.epoch(muxHost);
  const opened = await startSession(driver, io, {
    host: muxHost,
    name: windowNameToOpen,
    cwd: effectiveWorkingDir,
    worktree: target.worktree,
    launch: agentLaunch,
    agents: config.agents,
    agentOpts,
    brief: briefText,
    layout,
    runCommands: true,
    focus: !request.background,
    project,
    parentSession: effectiveParentSession,
    now: context.now,
  });
  if (epoch === null) {
    try {
      epoch = await driver.epoch(muxHost);
    } catch {
      epoch = null;
    }
  }

  const appendExtraWindow =
    request.newWindow &&
    !modeChanged &&
    sameMux &&
    (existingLane !== null ? primaryAlive : targetExists);

  const updatedLane = buildUpdatedLane({
    existingLane,
    target,
    handle: baseHandle,
    project,
    base,
    agent: agentName,
    mux: driver.id,
    mode: effectiveMode,
    persistedTarget,
    parentSession: effectiveParentSession,
    session: opened.session,
    launch: opened.launch,
    epoch,
    appendExtraWindow,
    existingSessionRef,
    resetExtraWindows: modeChanged || !sameMux,
    createdAt: context.now().toISOString(),
  });

  await writeLane(io, updatedLane);
  await writePointer(context, updatedLane);

  if (hooksRun > 0) {
    context.stdout.write("✓ Setup complete\n");
  }

  if (isRemote) {
    context.stdout.write(
      `✓ Started remote workspace '${updatedLane.handle}' on '${target.host}'\n`,
    );
  } else {
    context.stdout.write(
      `✓ Opened ${muxLabel(driver.id)} ${effectiveMode} for '${displayName}'\n  Worktree: ${target.worktree}\n`,
    );
  }
}

/** @type {import("../types.mjs").Command} */
export const command = {
  name: "open",
  aliases: [],
  summary: "Open a multiplexer session for an existing worktree.",
  flags: [
    {
      long: "background",
      short: "b",
      summary: "Open or keep the window or session without switching focus",
    },
    {
      long: "run-hooks",
      summary: "Re-run post_create hooks before opening",
    },
    {
      long: "force-files",
      summary: "Re-apply configured file copy and symlink operations",
    },
    {
      long: "new",
      short: "n",
      summary: "Open a new window even if one already exists",
    },
    {
      long: "mode",
      value: "MODE",
      summary: "Multiplexer mode: window or session",
    },
    {
      long: "session",
      short: "s",
      summary: "Open as a dedicated session (shorthand for --mode session)",
    },
    {
      long: "target-name",
      value: "TARGET_NAME",
      summary: "Explicit name for the multiplexer window or session",
    },
    {
      long: "parent-session",
      value: "PARENT_SESSION",
      summary: "Parent session label or id for window mode",
    },
    {
      long: "continue",
      short: "c",
      summary: "Resume the agent's latest conversation",
    },
    ...briefFlags,
    {
      long: "config",
      value: "CONFIG",
      summary: "Alternate project config file path",
    },
    {
      long: "mux",
      value: "MUX",
      summary: "Multiplexer driver to use (rex, tuios, herdr, tmux)",
    },
  ],
  positionals: [{ name: "names", required: false, variadic: true }],
  subcommands: [],
  async run(context, args) {
    const request = parseOpenInput(args);
    const lookupNames = request.names.length > 0 ? request.names : [null];

    /** @type {Array<{ rawName: string | null, target: Target | null, error: unknown }>} */
    const resolvedTargets = [];
    for (const name of lookupNames) {
      try {
        const target = await findTarget(context, name);
        resolvedTargets.push({ rawName: name, target, error: null });
      } catch (err) {
        resolvedTargets.push({ rawName: name, target: null, error: err });
      }
    }

    for (const entry of resolvedTargets) {
      if (entry.target && entry.target.host !== "local" && entry.target.lane) {
        checkRemoteFlags(request, entry.target.lane);
      }
    }

    const config = await context.config(
      request.configOverride !== undefined ? { projectFile: request.configOverride } : undefined,
    );

    const anyFound = resolvedTargets.some((entry) => entry.target !== null);
    const briefDoc =
      request.hasPrompt && (anyFound || !request.promptEditor)
        ? await loadBrief({
            text: request.promptText,
            file:
              request.promptFile !== undefined
                ? resolve(context.cwd, request.promptFile)
                : undefined,
            editor: request.promptEditor,
            env: context.env,
          })
        : null;
    const briefText = briefDoc ? briefDoc.body : null;

    const total = resolvedTargets.length;
    /** @type {unknown[]} */
    const failures = [];

    for (const entry of resolvedTargets) {
      try {
        if (entry.error !== null) {
          throw entry.error;
        }
        await openOneTarget({
          context,
          rawName: entry.rawName,
          target: /** @type {Target} */ (entry.target),
          request,
          config,
          briefText,
        });
      } catch (err) {
        if (err instanceof LaneError && err.kind === "timeout" && total === 1) {
          throw err;
        }
        const msg = err instanceof Error ? err.message : String(err);
        context.stderr.write(`✗ ${msg}\n`);
        failures.push(err);
      }
    }

    if (failures.length === 0) {
      return 0;
    }
    if (total === 1) {
      return EXIT.error;
    }
    if (failures.length === total) {
      throw new LaneError("error", `Failed to open all ${total} worktrees`);
    }
    throw new LaneError("error", `Failed to open ${failures.length} of ${total} worktrees`);
  },
};
