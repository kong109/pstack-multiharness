#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
  currentRun,
  launchAgent,
  withLedger,
} from "../../../hooks/ledger-hook.mjs";
import { loadLaneApi } from "../../lane/release.mjs";
import { roleDefaults } from "../../pstack-effort/scripts/sheet.mjs";
import {
  fallbackRoles,
  findSheet,
  native,
  resolveRole,
  trailRole,
} from "./resolve-models.mjs";

// Materialize the controller's defaults before crossing a machine or harness
// boundary. Only registered roles travel, never source paths, hooks or prose.
export function laneMap({ session = native, cwd, env, home }) {
  const { path } = findSheet({ session, cwd, env, home });
  const text = path ? readFileSync(path, "utf8") : "";
  const defaults = roleDefaults(session);
  const entries = new Map();
  for (const line of text.split(/\r?\n/)) {
    const i = line.indexOf(":");
    if (i < 0) continue;
    const name = line.slice(0, i).trim();
    if (defaults.has(name) || name === "default effort")
      entries.set(name, line.slice(i + 1).trim());
  }
  const rows = ["# pstack model configuration", ""];
  for (const [role, fallback] of defaults) {
    // Keep an unconfigured review blocked across nested lanes. Otherwise the
    // child's materialized Arena defaults could become eligible reviewers.
    if (
      role === trailRole &&
      !entries.has(role) &&
      !entries.has(fallbackRoles[role])
    ) {
      rows.push(role + ": inherit-parent");
      continue;
    }
    resolveRole(text, role, fallback, { session });
    const value =
      entries.get(role) ?? entries.get(fallbackRoles[role]) ?? fallback;
    rows.push(role + ": " + value);
  }
  rows.push(
    "default effort: " + (entries.get("default effort") ?? "session"),
    ""
  );
  return rows.join("\n");
}

function profile(cfg, options) {
  const launch = options.resolveAgent?.(cfg.agents, cfg.agent, {
    env: options.env,
  });
  const argv = launch?.argv ?? [];
  const value = (...flags) => {
    const i = argv.findIndex((arg) => flags.includes(arg));
    return i < 0 ? undefined : argv[i + 1];
  };
  const role =
    options.role ?? launch?.env?.PSTACK_ROLE ?? options.env?.PSTACK_ROLE;
  return {
    requestedHarness: options.harness ?? launch?.kind,
    requestedModel: options.model ?? value("-m", "--model"),
    requestedEffort:
      options.effort ??
      value("--effort", "--reasoning-effort", "--thinking") ??
      argv
        .find((arg) => arg.startsWith("model_reasoning_effort="))
        ?.split("=")[1],
    role,
    coordinates: options.coordinates ?? role === "coordinators",
  };
}

// Lane runs post_create on the destination after file transfer, before
// opening the agent. A remote host needs Node and Git, no controller path.
export function withLaneMap(ctx, options) {
  const encoded = Buffer.from(laneMap(options)).toString("base64");
  const installer = readFileSync(
    new URL("./install-lane-map.cjs", import.meta.url),
    "utf8"
  );
  if (/["$`\\]/.test(installer))
    throw new Error("Unexpected shell metacharacter in the map installer");
  const hook = 'node -e "' + installer + '" ' + encoded;
  const { env = ctx.env ?? process.env, cwd = ctx.cwd, pane } = options;
  const lane = !Object.hasOwn(options, "pane");
  const parent =
    lane &&
    withLedger(
      (ledger) =>
        currentRun(ledger, {
          env,
          cwd,
          harness: options.session,
          discoverSession: true,
          lazy: true,
        }),
      env
    );

  // Lane resolves the handle and destination after loading the config.
  // Its post_create environment has both for each item of a batch.
  let activeHook, cfg;
  function observe(io, host) {
    return {
      ...io,
      async exec(argv, opts) {
        const result = await io.exec(argv, opts);
        const handle = opts?.env?.LANE_HANDLE;
        if (handle && !result.code && argv.at(-1) === activeHook) {
          try {
            await launchAgent(
              { parent: await parent, env, cwd },
              {
                agentId: handle,
                kind: "lane",
                lane: handle,
                host,
                worktree: opts.env.LANE_WORKTREE_PATH,
                ...profile(cfg, options),
              }
            );
          } catch {
            // An unfamiliar lane profile must not break post_create.
          }
        }
        return result;
      },
    };
  }
  // A project can already copy the main checkout's map. A nested launch
  // needs its own pointer and map and must never copy another writer's leaves.
  const withoutMap = (files) => ({
    ...files,
    copy: files.copy.filter(
      (p) => !/^\.pstack\/(?:models\.md$|run\.json$|leaves(?:\/|$))/.test(p)
    ),
  });
  return {
    ...ctx,
    ...(ctx.local && lane && { local: observe(ctx.local, "local") }),
    ...(ctx.ioFor &&
      lane && {
        ioFor: async (host, mux) => observe(await ctx.ioFor(host, mux), host),
      }),
    async config(opts) {
      const config = await ctx.config(opts);
      const run = await parent;
      const pointer =
        pane ??
        (run?.agentId && {
          v: 1,
          runId: run.runId,
          parentId: run.agentId,
          runsDir: run.runsDir,
          repo: run.repo,
        });
      const command = pointer
        ? hook + " " + Buffer.from(JSON.stringify(pointer)).toString("base64")
        : hook;
      if (run?.agentId) {
        activeHook = command;
        cfg = config;
      }
      return {
        ...config,
        files: withoutMap(config.files),
        remote_files: withoutMap(config.remote_files),
        hooks: {
          ...config.hooks,
          post_create: [...config.hooks.post_create, command],
        },
      };
    },
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
) {
  try {
    const [flag, session, command, ...args] = process.argv.slice(2);
    if (flag !== "--session" || !session || command !== "add") {
      throw new Error(
        "Usage: lane-map.mjs --session <parent harness> add <lane add arguments>"
      );
    }
    if (
      args.some(
        (arg) =>
          ["--no-hooks", "--open-if-exists"].includes(arg) ||
          /^-[^-]*[Ho]/.test(arg)
      )
    ) {
      throw new Error(
        "Use a fresh lane with hooks enabled to inherit the parent map"
      );
    }
    const api = await loadLaneApi();
    const base = api.defaultContext();
    const ctx = withLaneMap(base, {
      session,
      env: base.env,
      cwd: base.cwd,
      resolveAgent: api.resolveAgent,
    });
    process.exitCode = await api.main([command, ...args], ctx);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
