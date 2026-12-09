import { LaneError } from "../errors.mjs";
import { findTarget, listLanes, sessionName } from "../lanes.mjs";

/** @type {import("../types.mjs").Command} */
export const command = {
  name: "shell",
  aliases: [],
  summary: "Open an interactive shell session in a remote lane's worktree",
  flags: [
    {
      long: "host",
      summary: "Accepted for compatibility (lane has no sandbox; shells always run on the host)",
    },
  ],
  positionals: [{ name: "name", required: true }],
  async run(context, args) {
    const name = /** @type {string} */ (args.name);

    let target;
    try {
      target = await findTarget(context, name);
    } catch (err) {
      if (err instanceof LaneError && err.kind === "notFound") {
        throw new LaneError(
          "error",
          `no remote workspace named '${name}'; \`lane list\` shows this repository's workspaces`,
        );
      }
      throw err;
    }

    if (target.host === "local") {
      throw new LaneError(
        "error",
        `'${name}' is a local worktree; \`lane shell\` opens shells on remote servers. Use \`cd "$(lane path ${name})"\``,
      );
    }

    const lane = target.lane;
    if (!lane) {
      throw new LaneError(
        "error",
        `no remote workspace named '${name}'; \`lane list\` shows this repository's workspaces`,
      );
    }

    const driver = await context.driverFor(lane.mux);
    /** @type {Set<string>} */
    const sessionRefs = new Set();
    for (const ref of [lane.session, ...(lane.extraWindows ?? [])]) {
      if (typeof ref === "string" && ref.length > 0) sessionRefs.add(ref);
    }
    try {
      const io = await context.ioFor(lane.host, lane.mux);
      const repoLanes = await listLanes(io, lane.worktree, { host: lane.host });
      for (const other of repoLanes) {
        if (!other.lane || other.foreign || other.lane.mux !== lane.mux) continue;
        for (const ref of [other.lane.session, ...(other.lane.extraWindows ?? [])]) {
          if (typeof ref === "string" && ref.length > 0) sessionRefs.add(ref);
        }
      }
    } catch {}
    for (const ref of sessionRefs) {
      if (await driver.isCurrent(ref)) {
        throw new LaneError(
          "error",
          "this pane is already on the server, in the workspace's worktree",
        );
      }
    }

    const [hostName, config] = await Promise.all([
      context.hostName(lane.host, lane.mux),
      context.config(),
    ]);

    const shellSessionName = sessionName(
      config.layout.windowPrefix,
      `${lane.target ?? lane.handle}-shell`,
    );

    await driver.open(hostName, {
      name: shellSessionName,
      cwd: lane.worktree,
      windows: [{ panes: [{}] }],
      mode: "session",
      focus: true,
    });

    return 0;
  },
};
