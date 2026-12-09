import { describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import * as rexModule from "../tools/lane-probe/rex.mjs";
import {
  OPERATIONS,
  assertPrefixed,
  assignHostRoles,
  buildTerminalOptions,
  createResourceTracker,
  formatMarkdownReport,
  loadConfigFromDisk,
  parseCliArgs,
  parseLaneConfig,
  resolveConfigPath,
  rexArgs,
  runProbe,
  selectProgramStatus,
  stripAnsi,
  translateKey,
} from "../tools/lane-probe/rex.mjs";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const probeToolPath = join(repoRoot, "tools", "lane-probe", "rex.mjs");

const FAST_TIMINGS = {
  commandTimeoutMs: 2_000,
  waitTimeoutSec: 2,
  pollIntervalMs: 0,
  readyTimeoutMs: 50,
  repeatStatusDelayMs: 0,
  typeStatusDelayMs: 0,
  afterTypeSettleMs: 0,
  watchTimeoutMs: 200,
};

async function withTempStateDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "probe-107-state-"));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function createFakeRexCluster({
  hosts = {},
  failAt = null,
  leakSessionAfterKill = false,
  onRun = null,
} = {}) {
  const servers = new Map();
  const createdNames = { sessions: [], windows: [], remoteFiles: [] };
  const commandsSeen = [];

  for (const [hostKey, spec] of Object.entries(hosts)) {
    const sessions = new Map();
    const windows = new Map();
    const blocks = new Map();
    const files = new Map();
    const streams = [];
    let seq = 1;

    const preList = [
      ...(spec.preExistingSession ? [spec.preExistingSession] : []),
      ...(spec.extraPreExistingSessions ?? []),
    ];
    for (const s of preList) {
      sessions.set(s.sessionId, {
        session_id: s.sessionId,
        label: s.label,
        active_window_id: s.windowId,
        windowIds: [s.windowId],
      });
      windows.set(s.windowId, {
        window_id: s.windowId,
        session_id: s.sessionId,
        label: s.windowLabel,
        blockIds: [s.blockId],
      });
      blocks.set(s.blockId, {
        block_id: s.blockId,
        session_id: s.sessionId,
        window_id: s.windowId,
        output: "preexisting",
        exitCode: null,
        title: "existing-title",
        foreground: { pid: 100, name: "zsh" },
        records: [],
      });
    }

    servers.set(hostKey, {
      spec,
      sessions,
      windows,
      blocks,
      files,
      streams,
      nextId(prefix) {
        return `${prefix}-${seq++}`;
      },
    });
  }

  function extractServer(args) {
    if (args[0] === "-S") {
      return { hostKey: args[1], rest: args.slice(2) };
    }
    return { hostKey: "local", rest: [...args] };
  }

  function parseFlag(args, shortFlag, longFlag) {
    for (let i = 0; i < args.length; i += 1) {
      if (args[i] === shortFlag || args[i] === longFlag) {
        return args[i + 1] ?? null;
      }
      if (longFlag && args[i].startsWith(`${longFlag}=`)) {
        return args[i].slice(longFlag.length + 1);
      }
    }
    return null;
  }

  function emitWatchEvent(srv, sessionId, payload) {
    const line = JSON.stringify(payload);
    for (const listener of srv.streams) {
      if (listener.sessionId === sessionId && !listener.killed) {
        listener.emit(line);
      }
    }
  }

  function simulateCommandExecution(srv, block, options) {
    const argv = options.command ?? [];
    const env = { ...(options.env ?? {}) };
    let cmdArgv = [...argv];

    if (cmdArgv[0] === "env") {
      cmdArgv.shift();
      while (cmdArgv.length > 0 && cmdArgv[0].includes("=") && !cmdArgv[0].startsWith("-")) {
        const eq = cmdArgv[0].indexOf("=");
        env[cmdArgv[0].slice(0, eq)] = cmdArgv[0].slice(eq + 1);
        cmdArgv.shift();
      }
    }

    const bin = cmdArgv[0] ?? "";
    const directNoShell = options.shell === "none";

    if (srv.spec.noJsRuntime && (bin === "node" || bin === "bun" || bin.endsWith("/node") || bin.endsWith("/bun"))) {
      block.output = `exec: ${bin}: not found`;
      block.exitCode = 127;
      return;
    }

    if (bin === "sh" && cmdArgv[1] === "-c") {
      if (srv.spec.noShellRuntime) {
        block.output = "exec: sh: not found";
        block.exitCode = 127;
        return;
      }
      const script = cmdArgv[2] ?? "";
      const rel = cmdArgv[4] ?? "";
      if (script.includes("echo CAN_CLEAN")) {
        block.output = "CAN_CLEAN";
        block.exitCode = 0;
        return;
      }
      if (script.includes("cat ")) {
        block.output = (srv.files.get(rel) ?? "").trim();
        block.exitCode = srv.files.has(rel) ? 0 : 1;
        return;
      }
      if (script.includes("rm -f ")) {
        srv.files.delete(rel);
        block.output = srv.files.has(rel) ? "STILL_EXISTS" : "REMOVED";
        block.exitCode = 0;
        return;
      }
    }

    if (directNoShell && bin === "node" && srv.spec.missingDirectNode) {
      block.output = "exec: node: not found";
      block.exitCode = 127;
      return;
    }

    if (bin === "git" && cmdArgv[1] === "--version") {
      block.output = "git version 2.47.0";
      block.exitCode = 0;
      return;
    }
    if (bin === "gh" && cmdArgv[1] === "--version") {
      block.output = "gh version 2.63.0";
      block.exitCode = 0;
      return;
    }
    if ((bin === "node" || bin.endsWith("/node")) && cmdArgv[1] === "--version") {
      block.output = "v22.12.0";
      block.exitCode = 0;
      return;
    }
    if (bin === "gh" && cmdArgv[1] === "auth" && cmdArgv[2] === "status") {
      if (srv.spec.ghAuthFailedOutput) {
        block.output = srv.spec.ghAuthFailedOutput;
        block.exitCode = 1;
        return;
      }
      block.output = `Logged in to github.com account ${srv.spec.account ?? "testuser"} (keyring)`;
      block.exitCode = 0;
      return;
    }
    if (bin === "git" && cmdArgv[1] === "ls-remote") {
      block.output = `abcdef1234567890\tHEAD (${cmdArgv[2]})`;
      block.exitCode = 0;
      return;
    }

    if ((bin === "node" || bin.endsWith("/node")) && cmdArgv[1] === "-e") {
      const script = cmdArgv[2] ?? "";
      const scriptArgs = cmdArgv.slice(3);

      if (script.includes("process.execPath")) {
        block.output = srv.spec.nodeExecPath ?? "/opt/node/bin/node";
        block.exitCode = 0;
        return;
      }
      if (script.includes("os').homedir()") && !script.includes("readFileSync") && !script.includes("rmSync")) {
        block.output = srv.spec.homeDir ?? "/home/testuser";
        block.exitCode = 0;
        return;
      }
      if (script.includes("process.argv.slice(1)")) {
        const dashIdx = scriptArgs.indexOf("--");
        const passed = dashIdx >= 0 ? scriptArgs.slice(dashIdx + 1) : scriptArgs;
        block.output = JSON.stringify(passed);
        block.exitCode = 0;
        return;
      }
      if (script.includes("process.exit(7)")) {
        block.output = "";
        block.exitCode = 7;
        return;
      }
      if (script.includes("PROBE_OUT_OK")) {
        block.output = "PROBE_OUT_OK\nPROBE_ERR_OK";
        block.exitCode = 0;
        return;
      }
      if (script.includes("PROBE_ENV_53")) {
        block.output = env.PROBE_ENV_53 ?? "";
        block.exitCode = 0;
        return;
      }
      if (script.includes("readFileSync")) {
        const rel = scriptArgs[0];
        block.output = (srv.files.get(rel) ?? "").trim();
        block.exitCode = srv.files.has(rel) ? 0 : 1;
        return;
      }
      if (script.includes("rmSync")) {
        const targetRel = scriptArgs[0] === "rel" ? scriptArgs[1] : scriptArgs[0];
        srv.files.delete(targetRel);
        block.output = srv.files.has(targetRel) ? "STILL_EXISTS" : "REMOVED";
        block.exitCode = 0;
        return;
      }
      if (script.includes("READY_SEND")) {
        block.mode = "send-echo";
        block.output = "READY_SEND\n";
        block.exitCode = null;
        return;
      }
      if (script.includes("READY_KEYS")) {
        block.mode = "keys-sigint";
        block.output = "READY_KEYS\n";
        block.exitCode = null;
        return;
      }
      if (script.includes("PROBE_LINE_")) {
        block.output = [1, 2, 3, 4, 5].map((i) => `PROBE_LINE_${i}`).join("\n");
        block.exitCode = 0;
        return;
      }
      if (script.includes("STAGE_WORKING_1")) {
        block.mode = "status-script";
        block.output = "STAGE_WORKING_1\n";
        block.title = "probe-53-title";
        block.foreground = { pid: 4242, name: "node" };
        block.omitTimestamps = Boolean(srv.spec.omitStatusTimestamps);
        block.records = [
          {
            state: "working",
            ...(block.omitTimestamps ? {} : { updated_at: "2026-12-08T10:00:00Z" }),
            owner: { pid: 4242, name: "node" },
          },
        ];
        block.exitCode = null;
        return;
      }
      if (script.includes("7501;state=working") && script.includes("state=done")) {
        block.output = "";
        block.exitCode = 0;
        queueMicrotask(() => {
          emitWatchEvent(srv, block.session_id, {
            type: "session_event",
            payload: {
              session_id: block.session_id,
              event: {
                type: "block_event",
                payload: {
                  block_id: block.block_id,
                  creator_name: "com.superlogical.terminal",
                  name: "program_status_changed",
                  payload: { id: "", record: { state: "working", updated_at: "2026-12-08T10:00:01Z" }, reason: "report" },
                },
              },
            },
          });
          emitWatchEvent(srv, block.session_id, {
            type: "session_event",
            payload: {
              session_id: block.session_id,
              event: {
                type: "block_event",
                payload: {
                  block_id: block.block_id,
                  creator_name: "com.superlogical.terminal",
                  name: "program_status_changed",
                  payload: { id: "", record: { state: "done", updated_at: "2026-12-08T10:00:02Z" }, reason: "report" },
                },
              },
            },
          });
        });
        return;
      }
      if (script.includes("process.exit(0)")) {
        block.output = "";
        block.exitCode = 0;
        return;
      }
    }

    block.output = "";
    block.exitCode = 0;
  }

  function handleStatusInput(block, text) {
    if (block.mode === "send-echo") {
      block.pendingLine = (block.pendingLine ?? "") + text;
      return;
    }
    if (block.mode === "status-script") {
      block.pendingLine = (block.pendingLine ?? "") + text;
    }
  }

  function handleEnter(block) {
    const line = block.pendingLine ?? "";
    block.pendingLine = "";
    if (block.mode === "send-echo") {
      block.output += `ECHO:${line}\n`;
      if (line.includes("PROBE_SEND_DONE")) {
        block.exitCode = 0;
      }
    } else if (block.mode === "status-script") {
      if (line.includes("REPEAT")) {
        block.output += "STAGE_WORKING_2\n";
        block.records = [
          {
            state: "working",
            ...(block.omitTimestamps ? {} : { updated_at: "2026-12-08T10:00:02Z" }),
            owner: { pid: 4242, name: "node" },
          },
        ];
      } else if (line.includes("BLOCKED")) {
        block.output += "STAGE_BLOCKED\n";
        block.records = [
          {
            state: "blocked",
            ...(block.omitTimestamps ? {} : { updated_at: "2026-12-08T10:00:03Z" }),
            owner: { pid: 4242, name: "node" },
          },
        ];
      } else if (line.includes("DONE")) {
        block.output += "STAGE_DONE\n";
        block.records = [
          {
            state: "done",
            ...(block.omitTimestamps ? {} : { updated_at: "2026-12-08T10:00:04Z" }),
            owner: { pid: 4242, name: "node" },
          },
        ];
      } else if (line.includes("EXIT")) {
        block.foreground = null;
        block.exitCode = 0;
        block.last_exit = { exit_code: 0 };
      }
    }
  }

  const defaultHandle = async (args) => {
    const { hostKey, rest } = extractServer(args);
    const srv = servers.get(hostKey);
    if (!srv || srv.spec.unreachable) {
      return {
        code: 1,
        stdout: "",
        stderr: srv?.spec?.unreachableStderr ?? `failed to connect to server ${hostKey}: connection refused`,
        durationMs: 3,
        timedOut: false,
      };
    }

    if (failAt && failAt(hostKey, rest)) {
      throw new Error(`injected failure on ${rest.join(" ")}`);
    }

    const cmd = rest[0];

    if (cmd === "whoami") {
      return {
        code: 0,
        stdout: JSON.stringify({
          rex_version: srv.spec.rexVersion ?? "1.0.1",
          api_revision: srv.spec.apiRevision ?? 31,
          instance_id: srv.spec.omitWhoamiInstanceId ? null : (srv.spec.instanceId ?? `inst-${hostKey}`),
          host_id: `host-${hostKey}`,
          account: srv.spec.account ?? "testuser",
          log_path: `${srv.spec.homeDir ?? "/home/testuser"}/.local/state/rex/rex.log`,
          tailscale: srv.spec.tailscale ?? null,
          location: srv.spec.callerLocation ?? null,
        }),
        stderr: "",
        durationMs: 2,
        timedOut: false,
      };
    }

      if (cmd === "ls") {
        const list = [...srv.sessions.values()].map((s) => ({
          session_id: s.session_id,
          label: s.label,
        }));
        return { code: 0, stdout: JSON.stringify(list), stderr: "", durationMs: 2, timedOut: false };
      }

      if (cmd === "new") {
        const label = rest[1];
        createdNames.sessions.push(label);
        const winLabel = parseFlag(rest, null, "--window") ?? `${label}-w0`;
        if (rest.includes("--window")) createdNames.windows.push(winLabel);
        const sid = srv.nextId("sess");
        const wid = srv.nextId("win");
        const bid = srv.nextId("blk");
        srv.sessions.set(sid, {
          session_id: sid,
          label,
          active_window_id: wid,
          windowIds: [wid],
        });
        srv.windows.set(wid, {
          window_id: wid,
          session_id: sid,
          label: winLabel,
          blockIds: [bid],
        });
        srv.blocks.set(bid, { block_id: bid, session_id: sid, window_id: wid, output: "", exitCode: null });
        return {
          code: 0,
          stdout: JSON.stringify({
            session_id: sid,
            label,
            initial_windows: [{ window_id: wid, label: winLabel, block_ids: [bid] }],
          }),
          stderr: "",
          durationMs: 4,
          timedOut: false,
        };
      }

      if (cmd === "kill") {
        const targetId = rest[1];
        if (!leakSessionAfterKill) {
          const sess = srv.sessions.get(targetId);
          if (sess) {
            for (const wid of sess.windowIds) {
              const win = srv.windows.get(wid);
              if (win) {
                for (const bid of win.blockIds) srv.blocks.delete(bid);
              }
              srv.windows.delete(wid);
            }
            srv.sessions.delete(targetId);
          }
        }
        return { code: 0, stdout: "", stderr: "", durationMs: 2, timedOut: false };
      }

      if (cmd === "cp") {
        const localFile = rest[rest.length - 2];
        const remoteSpec = rest[rest.length - 1];
        const remoteRel = remoteSpec.startsWith(":") ? remoteSpec.slice(1) : remoteSpec;
        createdNames.remoteFiles.push(remoteRel);
        const content = readFileSync(localFile, "utf8");
        srv.files.set(remoteRel, content);
        return { code: 0, stdout: "", stderr: "", durationMs: 5, timedOut: false };
      }

      if (cmd === "window") {
        const sub = rest[1];
        const sid = parseFlag(rest, "-s", "--session");
        const sess = srv.sessions.get(sid);
        if (!sess) return { code: 1, stdout: "", stderr: "session not found", durationMs: 1, timedOut: false };

        if (sub === "new") {
          const label = rest[4];
          createdNames.windows.push(label);
          const focusFalse = rest.includes("--focus=false");
          const wid = srv.nextId("win");
          const bid = srv.nextId("blk");
          sess.windowIds.push(wid);
          if (!focusFalse) sess.active_window_id = wid;
          srv.windows.set(wid, { window_id: wid, session_id: sid, label, blockIds: [bid] });
          srv.blocks.set(bid, { block_id: bid, session_id: sid, window_id: wid, output: "", exitCode: null });
          return {
            code: 0,
            stdout: JSON.stringify({ window_id: wid, label, block_ids: [bid] }),
            stderr: "",
            durationMs: 3,
            timedOut: false,
          };
        }
        if (sub === "rename") {
          const wid = rest[4];
          const newLabel = rest[5];
          createdNames.windows.push(newLabel);
          const win = srv.windows.get(wid);
          if (!win) return { code: 1, stdout: "", stderr: "window not found", durationMs: 1, timedOut: false };
          win.label = newLabel;
          return { code: 0, stdout: "", stderr: "", durationMs: 2, timedOut: false };
        }
        if (sub === "close") {
          const wid = rest[4];
          const win = srv.windows.get(wid);
          if (win) {
            for (const bid of win.blockIds) srv.blocks.delete(bid);
            srv.windows.delete(wid);
            sess.windowIds = sess.windowIds.filter((id) => id !== wid);
          }
          return { code: 0, stdout: "", stderr: "", durationMs: 2, timedOut: false };
        }
      }

      if (cmd === "session") {
        const sub = rest[1];
        if (sub === "inspect") {
          const sid = rest[2];
          const sess = srv.sessions.get(sid);
          if (!sess) return { code: 1, stdout: "", stderr: "not found", durationMs: 1, timedOut: false };
          const wins = sess.windowIds
            .map((wid) => srv.windows.get(wid))
            .filter(Boolean)
            .map((w) => ({
              window_id: w.window_id,
              label: w.label,
              focused_block_id: w.blockIds[0] ?? null,
              layers: [{ layer_id: `layer-${w.window_id}`, kind: "tiled", blocks: w.blockIds.map((bid) => ({ block_id: bid })) }],
            }));
          return {
            code: 0,
            stdout: JSON.stringify({
              session_id: sess.session_id,
              label: sess.label,
              active_window_id: sess.active_window_id,
              windows: wins,
            }),
            stderr: "",
            durationMs: 2,
            timedOut: false,
          };
        }
        if (sub === "rename") {
          const sid = rest[2];
          const newLabel = rest[3];
          createdNames.sessions.push(newLabel);
          const sess = srv.sessions.get(sid);
          if (!sess) return { code: 1, stdout: "", stderr: "not found", durationMs: 1, timedOut: false };
          sess.label = newLabel;
          return { code: 0, stdout: "", stderr: "", durationMs: 2, timedOut: false };
        }
      }

      if (cmd === "focus") {
        const sid = parseFlag(rest, "-s", "--session");
        const wid = rest[rest.length - 1];
        const sess = srv.sessions.get(sid);
        if (!sess || !srv.windows.has(wid)) {
          return { code: 1, stdout: "", stderr: "not found", durationMs: 1, timedOut: false };
        }
        sess.active_window_id = wid;
        return { code: 0, stdout: "", stderr: "", durationMs: 2, timedOut: false };
      }

      if (cmd === "split") {
        const sid = parseFlag(rest, "-s", "--session");
        const anchorBid = parseFlag(rest, "-b", "--block");
        const anchor = srv.blocks.get(anchorBid);
        if (!anchor) return { code: 1, stdout: "", stderr: "anchor not found", durationMs: 1, timedOut: false };
        const win = srv.windows.get(anchor.window_id);
        const newBid = srv.nextId("blk");
        win.blockIds.push(newBid);
        srv.blocks.set(newBid, {
          block_id: newBid,
          session_id: sid,
          window_id: win.window_id,
          output: "",
          exitCode: null,
        });
        return {
          code: 0,
          stdout: JSON.stringify({ anchor_id: anchorBid, block_ids: [newBid], split_ids: ["split:1"], revision: 2 }),
          stderr: "",
          durationMs: 3,
          timedOut: false,
        };
      }

      if (cmd === "wait") {
        const bid = rest[3];
        const block = srv.blocks.get(bid);
        if (!block) return { code: 1, stdout: "", stderr: "block not found", durationMs: 1, timedOut: false };
        return {
          code: 0,
          stdout: JSON.stringify({ exit_code: block.exitCode ?? 0 }),
          stderr: "",
          durationMs: 2,
          timedOut: false,
        };
      }

      if (cmd === "capture") {
        const bid = parseFlag(rest, "-b", "--block");
        const block = srv.blocks.get(bid);
        if (!block) return { code: 1, stdout: "", stderr: "block not found", durationMs: 1, timedOut: false };
        return { code: 0, stdout: `${block.output}\n`, stderr: "", durationMs: 2, timedOut: false };
      }

      if (cmd === "send") {
        const bid = parseFlag(rest, "-b", "--block");
        const sepIdx = rest.indexOf("--");
        const text = sepIdx >= 0 ? rest[sepIdx + 1] : rest[rest.length - 1];
        const block = srv.blocks.get(bid);
        if (!block) return { code: 1, stdout: "", stderr: "block not found", durationMs: 1, timedOut: false };
        handleStatusInput(block, text);
        return { code: 0, stdout: "", stderr: "", durationMs: 2, timedOut: false };
      }

      if (cmd === "send-key") {
        const bid = parseFlag(rest, "-b", "--block");
        const block = srv.blocks.get(bid);
        if (!block) return { code: 1, stdout: "", stderr: "block not found", durationMs: 1, timedOut: false };
        const keys = rest.slice(5);
        for (const key of keys) {
          if (key === "enter") handleEnter(block);
          if (key === "ctrl+c" && block.mode === "keys-sigint") {
            if (srv.spec.windowsCtrlC) {
              block.exitCode = 3221225786;
            } else {
              block.output += "GOT_SIGINT\n";
              block.exitCode = 0;
            }
          }
        }
        return { code: 0, stdout: "", stderr: "", durationMs: 2, timedOut: false };
      }

      if (cmd === "block") {
        const sub = rest[1];
        if (sub === "inspect") {
          const bid = rest[4];
          const block = srv.blocks.get(bid);
          if (!block) return { code: 1, stdout: "", stderr: "not_found", durationMs: 1, timedOut: false };
          return {
            code: 0,
            stdout: JSON.stringify({ block_id: block.block_id, session_id: block.session_id }),
            stderr: "",
            durationMs: 2,
            timedOut: false,
          };
        }
        if (sub === "close") {
          const bid = rest[4];
          const block = srv.blocks.get(bid);
          if (block) {
            const win = srv.windows.get(block.window_id);
            if (win) win.blockIds = win.blockIds.filter((id) => id !== bid);
            srv.blocks.delete(bid);
          }
          return { code: 0, stdout: "", stderr: "", durationMs: 2, timedOut: false };
        }
        if (sub === "call") {
          const bid = parseFlag(rest, "-b", "--block");
          const block = srv.blocks.get(bid);
          if (!block) return { code: 1, stdout: "", stderr: "not_found", durationMs: 1, timedOut: false };
          const method = rest[6];
          if (method === "format") {
            return {
              code: 0,
              stdout: JSON.stringify({ text: block.output }),
              stderr: "",
              durationMs: 2,
              timedOut: false,
            };
          }
          if (method === "com.superlogical.terminal.program_status") {
            return {
              code: 0,
              stdout: JSON.stringify({ records: block.records ?? [] }),
              stderr: "",
              durationMs: 2,
              timedOut: false,
            };
          }
          if (method === "com.superlogical.terminal.process") {
            return {
              code: 0,
              stdout: JSON.stringify({
                foreground: block.foreground ?? null,
                last_exit: block.last_exit ?? (block.exitCode !== null ? { exit_code: block.exitCode } : undefined),
              }),
              stderr: "",
              durationMs: 2,
              timedOut: false,
            };
          }
          if (method === "com.superlogical.terminal.title") {
            return {
              code: 0,
              stdout: JSON.stringify({ title: block.title ?? "" }),
              stderr: "",
              durationMs: 2,
              timedOut: false,
            };
          }
        }
      }

      if (cmd === "api" && rest[1] === "call") {
        const sid = parseFlag(rest, "-s", "--session");
        const hasSessionFlag = rest.includes("-s");
        const method = hasSessionFlag ? rest[4] : rest[2];
        const rawPayload = hasSessionFlag ? rest[5] : rest[3];
        const payload = rawPayload ? JSON.parse(rawPayload) : {};

        if (method === "server.status") {
          const seqList = srv.spec.serverStatusSequence;
          let instId = srv.spec.instanceId ?? `inst-${hostKey}`;
          if (Array.isArray(seqList) && seqList.length > 0) {
            srv.statusReads = (srv.statusReads ?? 0) + 1;
            instId = seqList[Math.min(srv.statusReads - 1, seqList.length - 1)];
          }
          return {
            code: 0,
            stdout: JSON.stringify({
              instance_id: instId,
              api_revision: srv.spec.apiRevision ?? 31,
            }),
            stderr: "",
            durationMs: 2,
            timedOut: false,
          };
        }
        if (method === "session.new_block") {
          const bid = srv.nextId("blk");
          const block = {
            block_id: bid,
            session_id: sid,
            window_id: null,
            output: "",
            exitCode: null,
            records: [],
          };
          srv.blocks.set(bid, block);
          simulateCommandExecution(srv, block, payload.options ?? {});
          return {
            code: 0,
            stdout: JSON.stringify({ block_id: bid }),
            stderr: "",
            durationMs: 3,
            timedOut: false,
          };
        }
        if (method === "session.new_window") {
          const sess = srv.sessions.get(sid);
          const wid = srv.nextId("win");
          const b1 = srv.nextId("blk");
          const b2 = srv.nextId("blk");
          const wLabel = payload.window_label;
          if (!payload.layout?.split?.before?.block || !payload.layout?.split?.after?.block) {
            return { code: 1, stdout: "", stderr: "bad_request: invalid split layout", durationMs: 1, timedOut: false };
          }
          createdNames.windows.push(wLabel);
          sess.windowIds.push(wid);
          if (payload.focus !== false || srv.spec.stealBgFocus) {
            sess.active_window_id = wid;
          }
          srv.windows.set(wid, { window_id: wid, session_id: sid, label: wLabel, blockIds: [b1, b2] });
          srv.blocks.set(b1, { block_id: b1, session_id: sid, window_id: wid, output: "", exitCode: null });
          srv.blocks.set(b2, { block_id: b2, session_id: sid, window_id: wid, output: "", exitCode: null });
          return {
            code: 0,
            stdout: JSON.stringify({ window_id: wid, block_ids: [b1, b2], revision: 2 }),
            stderr: "",
            durationMs: 3,
            timedOut: false,
          };
        }
        if (method === "session.create") {
          const newSid = srv.nextId("sess");
          const wid = srv.nextId("win");
          const b1 = srv.nextId("blk");
          const b2 = srv.nextId("blk");
          createdNames.sessions.push(payload.label);
          const wLabel = payload.initial_windows?.[0]?.window_label ?? `${payload.label}-w`;
          createdNames.windows.push(wLabel);
          srv.sessions.set(newSid, {
            session_id: newSid,
            label: payload.label,
            active_window_id: wid,
            windowIds: [wid],
          });
          srv.windows.set(wid, { window_id: wid, session_id: newSid, label: wLabel, blockIds: [b1, b2] });
          srv.blocks.set(b1, { block_id: b1, session_id: newSid, window_id: wid, output: "", exitCode: null });
          srv.blocks.set(b2, { block_id: b2, session_id: newSid, window_id: wid, output: "", exitCode: null });
          return {
            code: 0,
            stdout: JSON.stringify({
              session_id: newSid,
              initial_windows: [{ window_id: wid, block_ids: [b1, b2], revision: 1 }],
            }),
            stderr: "",
            durationMs: 4,
            timedOut: false,
          };
        }
        if (method === "block.event") {
          const block = srv.blocks.get(payload.block_id);
          if (!block) return { code: 1, stdout: "", stderr: "not_found", durationMs: 1, timedOut: false };
          if (payload.event?.type === "paste") {
            handleStatusInput(block, payload.event.payload?.text ?? "");
          }
          return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: "", durationMs: 2, timedOut: false };
        }
        if (method === "target.resolve") {
          if (srv.spec.targetResolveFails) {
            return { code: 1, stdout: "", stderr: "method not found: target.resolve", durationMs: 1, timedOut: false };
          }
          if (hasSessionFlag) {
            return { code: 1, stdout: "", stderr: "bad_request: unexpected session_id", durationMs: 1, timedOut: false };
          }
          const query = Array.isArray(payload.queries) ? payload.queries[0] : payload.target;
          const kinds = payload.kinds ?? ["block", "window", "session"];
          if (kinds.includes("block") && srv.blocks.has(query)) {
            const b = srv.blocks.get(query);
            return {
              code: 0,
              stdout: JSON.stringify({
                results: [{ query, status: "resolved", target: { kind: "block", session_id: b.session_id, window_id: b.window_id, block_id: b.block_id, label: "" } }],
              }),
              stderr: "",
              durationMs: 2,
              timedOut: false,
            };
          }
          if (kinds.includes("window")) {
            for (const w of srv.windows.values()) {
              if (w.window_id === query || w.label === query) {
                return {
                  code: 0,
                  stdout: JSON.stringify({
                    results: [{ query, status: "resolved", target: { kind: "window", session_id: w.session_id, window_id: w.window_id, label: w.label } }],
                  }),
                  stderr: "",
                  durationMs: 2,
                  timedOut: false,
                };
              }
            }
          }
          if (kinds.includes("session")) {
            for (const s of srv.sessions.values()) {
              if (s.session_id === query || s.label === query) {
                return {
                  code: 0,
                  stdout: JSON.stringify({
                    results: [{ query, status: "resolved", target: { kind: "session", session_id: s.session_id, label: s.label } }],
                  }),
                  stderr: "",
                  durationMs: 2,
                  timedOut: false,
                };
              }
            }
          }
          return {
            code: 0,
            stdout: JSON.stringify({ results: [{ query, status: "not_found" }] }),
            stderr: "",
            durationMs: 2,
            timedOut: false,
          };
        }
      }

      return { code: 1, stdout: "", stderr: `unhandled fake command: ${rest.join(" ")}`, durationMs: 1, timedOut: false };
  };

  const runner = {
    async run(args, opts) {
      commandsSeen.push(args);
      if (onRun) {
        const { hostKey, rest } = extractServer(args);
        const srv = servers.get(hostKey);
        return onRun({ hostKey, rest, srv, args, opts, next: () => defaultHandle(args) });
      }
      return defaultHandle(args);
    },

    spawnStreaming(args) {
      const { hostKey, rest } = extractServer(args);
      const srv = servers.get(hostKey);
      const sid = parseFlag(rest, "-s", "--session");
      const listeners = [];
      const streamHandle = {
        sessionId: sid,
        killed: false,
        emit(line) {
          for (const fn of listeners) fn(line);
        },
      };
      if (srv) srv.streams.push(streamHandle);
      return {
        onLine(fn) {
          listeners.push(fn);
        },
        onClose() {},
        kill() {
          streamHandle.killed = true;
        },
      };
    },
  };

  return { runner, servers, createdNames, commandsSeen };
}

describe("config parsing and host role assignment", () => {
  test("parses block and flow YAML with hosts, parity.repo, and github accounts", () => {
    const yaml = [
      "hosts:",
      "  alpha-linux: { os: linux, projects: /home/testuser/projects, rex: alpha-linux }",
      "  beta-mac:",
      "    os: macos",
      "    projects: /Users/testuser/src",
      "    rex: beta-mac",
      "  gamma-win: { os: windows, projects: C:/Users/testuser/projects, rex: gamma-win }",
      "  delta-linux: { os: linux, projects: /home/testuser/extra }",
      "parity:",
      "  repo: acme/scratch-repo",
      "github:",
      "  author: testauthor",
      "  reviewer: testreviewer",
    ].join("\n");

    const parsed = parseLaneConfig(yaml);
    expect(parsed.parity.repo).toBe("acme/scratch-repo");
    expect(parsed.github).toEqual({ author: "testauthor", reviewer: "testreviewer" });
    expect(Object.keys(parsed.hosts)).toEqual(["alpha-linux", "beta-mac", "gamma-win", "delta-linux"]);
    expect(parsed.hosts["delta-linux"].rex).toBeUndefined();

    const targets = assignHostRoles(parsed.hosts, "macos");
    expect(targets.map((t) => ({ role: t.role, key: t.key, os: t.os, rexHost: t.rexHost }))).toEqual([
      { role: "the controller", key: "local", os: "macos", rexHost: null },
      { role: "the Linux host", key: "alpha-linux", os: "linux", rexHost: "alpha-linux" },
      { role: "the macOS host", key: "beta-mac", os: "macos", rexHost: "beta-mac" },
      { role: "the Windows host", key: "gamma-win", os: "windows", rexHost: "gamma-win" },
      { role: "the Linux host #2", key: "delta-linux", os: "linux", rexHost: null },
    ]);
  });

  test("resolves config path precedence (--config > absolute XDG_CONFIG_HOME > ~/.config)", () => {
    expect(resolveConfigPath({ cliConfig: "/tmp/custom.yaml", env: { XDG_CONFIG_HOME: "/xdg" }, home: "/home/u" }))
      .toBe("/tmp/custom.yaml");
    expect(resolveConfigPath({ env: { XDG_CONFIG_HOME: "/xdg/cfg" }, home: "/home/u" }))
      .toBe("/xdg/cfg/lane/config.yaml");
    expect(resolveConfigPath({ env: { XDG_CONFIG_HOME: "relative/path" }, home: "/home/u" }))
      .toBe("/home/u/.config/lane/config.yaml");
  });

  test("rejects invalid YAML, invalid os, and missing config file cleanly", () => {
    expect(() => parseLaneConfig("hosts:\n  bad: { os: plan9, projects: /tmp }")).toThrow(/invalid os/);
    expect(() => parseLaneConfig("- just\n- a\n- list")).toThrow(/mapping/);
    expect(() => loadConfigFromDisk("/nonexistent/probe-53-missing/config.yaml")).toThrow(/not found/);
  });
});

describe("Rex pure helpers", () => {
  test("translateKey maps tmux key names and modifiers to Rex send-key syntax", () => {
    expect(translateKey("Enter")).toBe("enter");
    expect(translateKey("Escape")).toBe("escape");
    expect(translateKey("Tab")).toBe("tab");
    expect(translateKey("BTab")).toBe("shift+tab");
    expect(translateKey("S-Tab")).toBe("shift+tab");
    expect(translateKey("Space")).toBe("space");
    expect(translateKey("BSpace")).toBe("backspace");
    expect(translateKey("DC")).toBe("delete");
    expect(translateKey("Up")).toBe("up");
    expect(translateKey("PPage")).toBe("pageup");
    expect(translateKey("NPage")).toBe("pagedown");
    expect(translateKey("C-c")).toBe("ctrl+c");
    expect(translateKey("C-d")).toBe("ctrl+d");
    expect(translateKey("M-x")).toBe("alt+x");
    expect(translateKey("S-Left")).toBe("shift+left");
    expect(translateKey("C-M-x")).toBe("ctrl+alt+x");
  });

  test("selectProgramStatus enforces urgency order, latest updated_at tie-break, and foreground ownership", () => {
    const fg = { pid: 500, name: "claude" };
    const records = [
      { state: "done", updated_at: "2026-12-08T10:00:09Z", owner: { pid: 500, name: "claude" } },
      { state: "working", updated_at: "2026-12-08T10:00:05Z", owner: { pid: 500, name: "claude" } },
      { state: "blocked", updated_at: "2026-12-08T10:00:01Z", owner: { pid: 999, name: "other" } },
      { state: "error", updated_at: "2026-12-08T10:00:08Z", owner: { pid: 500, name: "claude" } },
    ];
    expect(selectProgramStatus(records, fg)?.state).toBe("working");

    const tiedWorking = [
      { state: "working", updated_at: "2026-12-08T10:00:02Z", owner: { pid: 500, name: "claude" } },
      { state: "working", updated_at: "2026-12-08T10:00:07Z", owner: { pid: 500, name: "claude" } },
    ];
    expect(selectProgramStatus(tiedWorking, fg)?.updatedAt).toBe("2026-12-08T10:00:07Z");

    const blockedWins = [
      { state: "working", updated_at: "2026-12-08T10:00:09Z" },
      { state: "blocked", updated_at: "2026-12-08T10:00:01Z", owner: { pid: 500, name: "claude" } },
    ];
    expect(selectProgramStatus(blockedWins, fg)?.state).toBe("blocked");

    expect(
      selectProgramStatus([{ state: "working", updated_at: "2026-12-08T10:00:01Z", owner: { pid: 111, name: "zsh" } }], fg),
    ).toBeNull();
  });

  test("buildTerminalOptions uses native env on rev >= 31 and POSIX env wrapper on rev < 31", () => {
    const rev31 = buildTerminalOptions({
      argv: ["node", "-v"],
      cwd: "/work",
      env: { FOO: "bar" },
      shell: "none",
      keepOpen: true,
      apiRevision: 31,
      os: "linux",
    });
    expect(rev31).toEqual({
      command: ["node", "-v"],
      shell: "none",
      login: false,
      cwd: "/work",
      env: { FOO: "bar" },
      exit: { on_completion: false },
    });

    const rev24 = buildTerminalOptions({
      argv: ["node", "-v"],
      env: { FOO: "bar", BAZ: "1" },
      shell: "none",
      keepOpen: false,
      apiRevision: 24,
      os: "macos",
    });
    expect(rev24).toEqual({
      command: ["env", "FOO=bar", "BAZ=1", "node", "-v"],
      shell: "none",
      login: false,
      exit: { on_completion: true },
    });
    expect(rev24.env).toBeUndefined();

    const rev24Win = buildTerminalOptions({
      argv: ["node", "-v"],
      env: { FOO: "bar" },
      apiRevision: 24,
      os: "windows",
    });
    expect(rev24Win.command).toEqual(["node", "-v"]);
    expect(rev24Win.env).toBeUndefined();
  });

  test("rexArgs, stripAnsi, assertPrefixed, and parseCliArgs behave as documented", () => {
    expect(rexArgs(null, ["ls", "--json"])).toEqual(["ls", "--json"]);
    expect(rexArgs("alpha-linux", ["ls", "--json"])).toEqual(["-S", "alpha-linux", "ls", "--json"]);
    expect(stripAnsi("\x1b]0;title\x07\x1b[32mhello\x1b[0m\r\nworld")).toBe("hello\nworld");
    expect(assertPrefixed("probe-53-abc-main", "probe-53-")).toBe("probe-53-abc-main");
    expect(() => assertPrefixed("unprefixed-main", "probe-53-")).toThrow(/must start with prefix/);

    const tracker = createResourceTracker({ issueNumber: 53, runId: "112233" });
    expect(tracker.name("main")).toBe("probe-53-112233-main");
    tracker.trackSession("s-1", tracker.name("main"));
    expect(tracker.sessions.has("s-1")).toBe(true);
    expect(() => tracker.trackSession("s-2", "bad-label")).toThrow(/must start with prefix/);
    expect(() => tracker.trackRemoteTempPath({ path: "unprefixed.txt", os: "linux" })).toThrow(/must start with prefix/);
    expect(parseCliArgs(["--format", "json", "--issue", "99", "--host", "alpha-linux"])).toEqual({
      config: null,
      stateDir: null,
      host: "alpha-linux",
      format: "json",
      jsonOut: null,
      mdOut: null,
      issue: 99,
      help: false,
    });
    expect(() => parseCliArgs(["--format", "xml"])).toThrow(/--format/);
  });
});

describe("runProbe offline end-to-end behavior", () => {
  const sampleConfig = parseLaneConfig(
    [
      "hosts:",
      "  alpha-linux: { os: linux, projects: /home/testuser/projects, rex: alpha-linux }",
      "  gamma-win: { os: windows, projects: C:/Users/testuser/projects, rex: gamma-win }",
      "parity:",
      "  repo: acme/scratch-repo",
      "github:",
      "  author: testauthor",
    ].join("\n"),
  );

  test("probes all 18 operations across controller, Linux, and Windows hosts with closed-vocabulary output and verified cleanup", async () => {
    await withTempStateDir(async (stateDir) => {
    const fake = createFakeRexCluster({
      hosts: {
        local: {
          rexVersion: "0.1.0-preview.25",
          apiRevision: 24,
          instanceId: "inst-ctrl",
          account: "localuser",
          homeDir: "/Users/localuser",
          callerLocation: {
            session_id: "sess-existing-ctrl",
            window_id: "win-existing-ctrl",
            block_id: "blk-existing-ctrl",
          },
          preExistingSession: {
            sessionId: "sess-existing-ctrl",
            label: "private-work-session",
            windowId: "win-existing-ctrl",
            windowLabel: "private-win",
            blockId: "blk-existing-ctrl",
          },
        },
        "alpha-linux": {
          rexVersion: "1.0.1",
          apiRevision: 31,
          instanceId: "inst-linux",
          account: "testuser",
          homeDir: "/home/testuser",
          missingDirectNode: true,
          nodeExecPath: "/home/testuser/.nvm/node",
          tailscale: { dns_name: "alpha-linux.tail999.ts.net", account: { login_name: "testuser@example.test" } },
          preExistingSession: {
            sessionId: "sess-existing-lnx",
            label: "secret-project-lnx",
            windowId: "win-existing-lnx",
            windowLabel: "main",
            blockId: "blk-existing-lnx",
          },
        },
        "gamma-win": {
          rexVersion: "1.0.1",
          apiRevision: 31,
          instanceId: "inst-win",
          account: "testuser",
          homeDir: "C:/Users/testuser",
          preExistingSession: {
            sessionId: "sess-existing-win",
            label: "secret-project-win",
            windowId: "win-existing-win",
            windowLabel: "main",
            blockId: "blk-existing-win",
          },
        },
      },
    });

    const report = await runProbe({
      config: sampleConfig,
      runner: fake.runner,
      issueNumber: 53,
      runId: "abcdef",
      platform: "darwin",
      localHome: "/Users/localuser",
      localUser: "localuser",
      env: { REX_BLOCK: "blk-existing-ctrl" },
      timings: FAST_TIMINGS,
      now: () => "2026-12-08T12:00:00.000Z",
      stateDir,
    });

    expect(report.operations).toEqual([...OPERATIONS]);
    expect(report.hosts.map((h) => h.role)).toEqual([
      "the controller",
      "the Linux host",
      "the Windows host",
    ]);

    for (const host of report.hosts) {
      expect(host.available).toBe(true);
      expect(host.rexVersionPresent).toBe(true);
      expect(host.rexVersion).toBeUndefined();
      expect(host.cleanup.verified).toBe(true);
      expect(host.cleanup.remainingSessions).toEqual([]);
      expect(host.cleanup.remainingFiles).toEqual([]);
      for (const op of OPERATIONS) {
        expect(host.operations[op]?.ok).toBe(true);
        expect(host.operations[op]?.status).toBe("pass");
      }
      expect(host.toolingPath.loginShell.git.found).toBe(true);
      expect(host.toolingPath.loginShell.gh.found).toBe(true);
      expect(host.toolingPath.loginShell.node.found).toBe(true);
    }

    const linuxHost = report.hosts.find((h) => h.role === "the Linux host");
    expect(linuxHost.toolingPath.directNoShell.node.found).toBe(false);
    expect(linuxHost.toolingPath.nodeBinResolvedViaLoginShell).toBe(true);
    expect(linuxHost.toolingPath.nodeBin).toBeUndefined();
    expect(linuxHost.toolingPath.nodeBinWithheldBytes).toBeGreaterThan(0);

    const winHost = report.hosts.find((h) => h.role === "the Windows host");
    expect(winHost.windowsGithub.ghAuth.ok).toBe(true);
    expect(winHost.windowsGithub.ghAuth.store).toBe("keyring");
    expect(winHost.windowsGithub.gitLsRemote.ok).toBe(true);

    expect(fake.createdNames.sessions.length).toBeGreaterThan(0);
    for (const name of [...fake.createdNames.sessions, ...fake.createdNames.windows, ...fake.createdNames.remoteFiles]) {
      expect(name.startsWith("probe-53-")).toBe(true);
    }

    const md = formatMarkdownReport(report);
    for (const op of OPERATIONS) {
      expect(md).toContain(`| ${op} |`);
    }
    for (const role of ["the controller", "the Linux host", "the Windows host"]) {
      expect(md).toContain(role);
    }
    expect(md).toContain("Windows GitHub Check");

    const combined = JSON.stringify(report) + "\n" + md;
    for (const forbidden of [
      "alpha-linux",
      "gamma-win",
      "testuser",
      "localuser",
      "testauthor",
      "acme/scratch-repo",
      "tail999.ts.net",
      "example.test",
      "private-work-session",
      "secret-project-lnx",
      "secret-project-win",
    ]) {
      expect(combined).not.toContain(forbidden);
    }
    });
  });

  test("guarantees cleanup in finally when a mid-probe operation throws", async () => {
    await withTempStateDir(async (stateDir) => {
    const fake = createFakeRexCluster({
      hosts: {
        local: {
          rexVersion: "1.0.1",
          apiRevision: 31,
          instanceId: "inst-ctrl",
          account: "localuser",
          homeDir: "/Users/localuser",
        },
      },
      failAt: (_host, rest) => rest[0] === "focus",
    });

    const report = await runProbe({
      config: { hosts: {}, parity: { repo: null }, github: { author: null, reviewer: null } },
      runner: fake.runner,
      issueNumber: 53,
      runId: "err123",
      platform: "darwin",
      localHome: "/Users/localuser",
      localUser: "localuser",
      env: {},
      timings: FAST_TIMINGS,
      stateDir,
    });

    const ctrl = report.hosts[0];
    expect(ctrl.operations.focus.ok).toBe(false);
    expect(ctrl.operations.focus.status).toBe("fail");
    expect(ctrl.operations.focus.failureKind).toBe("unknown");
    expect(ctrl.operations.focus.detail).toBe("unknown");
    expect(ctrl.operations.focus.withheldBytes).toBeGreaterThan(0);
    expect(ctrl.cleanup.verified).toBe(true);
    expect(fake.servers.get("local").sessions.size).toBe(0);
    });
  });

  test("cleanup verification detects and reports leaked probe-53-* sessions", async () => {
    await withTempStateDir(async (stateDir) => {
    const fake = createFakeRexCluster({
      hosts: {
        local: {
          rexVersion: "1.0.1",
          apiRevision: 31,
          instanceId: "inst-ctrl",
          account: "localuser",
          homeDir: "/Users/localuser",
        },
      },
      leakSessionAfterKill: true,
    });

    const report = await runProbe({
      config: { hosts: {}, parity: { repo: null }, github: { author: null, reviewer: null } },
      runner: fake.runner,
      issueNumber: 53,
      runId: "leak99",
      platform: "darwin",
      localHome: "/Users/localuser",
      localUser: "localuser",
      env: {},
      timings: FAST_TIMINGS,
      stateDir,
    });

    const ctrl = report.hosts[0];
    expect(ctrl.cleanup.verified).toBe(false);
    expect(ctrl.cleanup.remainingSessions.some((s) => s.startsWith("probe-53-leak99-"))).toBe(true);
    });
  });

  test("marks unreachable and unconfigured hosts as not_possible without crashing healthy hosts", async () => {
    await withTempStateDir(async (stateDir) => {
    const cfg = parseLaneConfig(
      [
        "hosts:",
        "  dead-linux: { os: linux, projects: /home/testuser/projects, rex: dead-linux }",
        "  norex-mac: { os: macos, projects: /Users/testuser/projects }",
      ].join("\n"),
    );

    const fake = createFakeRexCluster({
      hosts: {
        local: {
          rexVersion: "1.0.1",
          apiRevision: 31,
          instanceId: "inst-ctrl",
          account: "localuser",
          homeDir: "/Users/localuser",
        },
        "dead-linux": { unreachable: true },
      },
    });

    const report = await runProbe({
      config: cfg,
      runner: fake.runner,
      issueNumber: 53,
      runId: "mixed1",
      platform: "darwin",
      localHome: "/Users/localuser",
      localUser: "localuser",
      env: {},
      timings: FAST_TIMINGS,
      stateDir,
    });

    expect(report.hosts).toHaveLength(3);
    expect(report.hosts[0].available).toBe(true);
    expect(report.hosts[0].cleanup.verified).toBe(true);

    const dead = report.hosts[1];
    expect(dead.role).toBe("the Linux host");
    expect(dead.available).toBe(false);
    expect(dead.operations.available.ok).toBe(false);
    for (const op of OPERATIONS.filter((o) => o !== "available")) {
      expect(dead.operations[op].status).toBe("not_possible");
      expect(dead.operations[op].detail).toBe("host-unreachable");
    }

    const noRex = report.hosts[2];
    expect(noRex.role).toBe("the macOS host");
    expect(noRex.available).toBe(false);
    expect(noRex.operations.available.status).toBe("not_possible");
    expect(noRex.operations.exec.status).toBe("not_possible");
    expect(noRex.operations.exec.detail).toBe("no-rex-host");
    });
  });

  test("CLI --help works directly and through a symlink without touching hosts", () => {
    const direct = spawnSync("bun", [probeToolPath, "--help"], { encoding: "utf8" });
    expect(direct.status).toBe(0);
    expect(direct.stdout).toContain("Usage: bun tools/lane-probe/rex.mjs");

    const dir = mkdtempSync(join(tmpdir(), "probe-53-symlink-"));
    try {
      const linked = join(dir, "repo");
      symlinkSync(repoRoot, linked);
      const viaLink = spawnSync("bun", [join(linked, "tools", "lane-probe", "rex.mjs"), "--help"], {
        encoding: "utf8",
      });
      expect(viaLink.status).toBe(0);
      expect(viaLink.stdout).toContain("Usage: bun tools/lane-probe/rex.mjs");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Round 2 verification regressions", () => {
  test("withholds remote homes, usernames, ssh host specs, mixed-case hosts, and failed gh auth logins on failure paths", async () => {
    await withTempStateDir(async (stateDir) => {
    const cfg = parseLaneConfig(
      [
        "hosts:",
        "  box-win: { os: windows, projects: C:/Users/WinSecretUser/work, rex: ssh://SshRemoteUser@WinTargetBox:2222 }",
        "  dead-lnx: { os: linux, projects: /home/LnxSecretUser/src, rex: ssh://LnxSshUser@DeadBoxHost:22 }",
        "parity:",
        "  repo: SecretOrg/SecretRepo",
      ].join("\n"),
    );

    const fake = createFakeRexCluster({
      hosts: {
        local: {
          rexVersion: "1.0.1",
          apiRevision: 31,
          instanceId: "inst-ctrl",
          account: "LocalSecret",
          homeDir: "/Users/LocalSecret",
        },
        "ssh://SshRemoteUser@WinTargetBox:2222": {
          rexVersion: "1.0.1",
          apiRevision: 31,
          instanceId: "inst-win",
          account: "WinSecretUser",
          homeDir: "C:/Users/WinSecretUser",
          ghAuthFailedOutput:
            "X Failed to log in to github.com account SecretGhUser (keyring)\n" +
            "  - The token in keyring is invalid.\n" +
            "  - To re-authenticate, run: gh auth login -h github.com -u SecretGhUser",
        },
        "ssh://LnxSshUser@DeadBoxHost:22": {
          unreachable: true,
          unreachableStderr:
            "ssh: connect to host deadboxhost port 22 for lnxsshuser (/home/LnxSecretUser/.ssh/id_ed25519): connection refused",
        },
      },
    });

    const report = await runProbe({
      config: cfg,
      runner: fake.runner,
      issueNumber: 53,
      runId: "scrub2",
      platform: "darwin",
      localHome: "/Users/LocalSecret",
      localUser: "LocalSecret",
      env: {},
      timings: FAST_TIMINGS,
      stateDir,
    });

    const win = report.hosts.find((h) => h.role === "the Windows host");
    expect(win.windowsGithub.ghAuth.ok).toBe(false);

    const lnx = report.hosts.find((h) => h.role === "the Linux host");
    expect(lnx.available).toBe(false);

    const combined = JSON.stringify(report) + "\n" + formatMarkdownReport(report);
    for (const secret of [
      "WinSecretUser",
      "SshRemoteUser",
      "WinTargetBox",
      "wintargetbox",
      "LnxSecretUser",
      "LnxSshUser",
      "DeadBoxHost",
      "deadboxhost",
      "SecretGhUser",
      "SecretOrg",
      "SecretRepo",
      "LocalSecret",
    ]) {
      expect(combined.toLowerCase()).not.toContain(secret.toLowerCase());
    }
    });
  });

  test("sweeps orphaned probe-53-<runId>- sessions after lost creation reply without touching look-alike or foreign sessions", async () => {
    await withTempStateDir(async (stateDir) => {
    let droppedOnce = false;
    const fake = createFakeRexCluster({
      hosts: {
        local: {
          rexVersion: "1.0.1",
          apiRevision: 31,
          instanceId: "inst-ctrl",
          account: "localuser",
          homeDir: "/Users/localuser",
          extraPreExistingSessions: [
            { sessionId: "s-keep-1", label: "probe-5-other", windowId: "w-k1", windowLabel: "k1", blockId: "b-k1" },
            { sessionId: "s-keep-2", label: "probe-530-other", windowId: "w-k2", windowLabel: "k2", blockId: "b-k2" },
            { sessionId: "s-keep-3", label: "probe-53-other-main", windowId: "w-k3", windowLabel: "k3", blockId: "b-k3" },
            { sessionId: "s-keep-4", label: "my-probe-53-keep", windowId: "w-k4", windowLabel: "k4", blockId: "b-k4" },
          ],
        },
      },
      onRun: async ({ rest, next }) => {
        if (!droppedOnce && rest[0] === "new" && rest[1]?.startsWith("probe-53-sweep1-sess-1")) {
          droppedOnce = true;
          await next();
          return { code: 1, stdout: "", stderr: "transport timeout after create", durationMs: 5, timedOut: true };
        }
        return next();
      },
    });

    const report = await runProbe({
      config: { hosts: {}, parity: { repo: null }, github: { author: null, reviewer: null } },
      runner: fake.runner,
      issueNumber: 53,
      runId: "sweep1",
      platform: "darwin",
      localHome: "/Users/localuser",
      localUser: "localuser",
      env: {},
      timings: FAST_TIMINGS,
      stateDir,
    });

    expect(droppedOnce).toBe(true);
    const ctrl = report.hosts[0];
    expect(ctrl.cleanup.verified).toBe(true);
    expect(ctrl.cleanup.remainingSessions).toEqual([]);
    const remainingLabels = [...fake.servers.get("local").sessions.values()].map((s) => s.label).sort();
    expect(remainingLabels).toEqual([
      "my-probe-53-keep",
      "probe-5-other",
      "probe-53-other-main",
      "probe-530-other",
    ]);
    });
  });

  test("put uses shell fallback without node/bun and skips upload when no removal command exists", async () => {
    await withTempStateDir(async (stateDir) => {
    const withShell = createFakeRexCluster({
      hosts: {
        local: {
          rexVersion: "1.0.1",
          apiRevision: 31,
          instanceId: "inst-ctrl",
          account: "localuser",
          homeDir: "/Users/localuser",
          noJsRuntime: true,
        },
      },
    });

    const shellReport = await runProbe({
      config: { hosts: {}, parity: { repo: null }, github: { author: null, reviewer: null } },
      runner: withShell.runner,
      issueNumber: 53,
      runId: "shput1",
      platform: "darwin",
      localHome: "/Users/localuser",
      localUser: "localuser",
      env: {},
      timings: FAST_TIMINGS,
      stateDir,
    });

    expect(shellReport.hosts[0].operations.put.ok).toBe(true);
    expect(shellReport.hosts[0].cleanup.verified).toBe(true);
    expect(withShell.servers.get("local").files.size).toBe(0);

    const noShell = createFakeRexCluster({
      hosts: {
        local: {
          rexVersion: "1.0.1",
          apiRevision: 31,
          instanceId: "inst-ctrl",
          account: "localuser",
          homeDir: "/Users/localuser",
          noJsRuntime: true,
          noShellRuntime: true,
        },
      },
    });

    const noShellReport = await runProbe({
      config: { hosts: {}, parity: { repo: null }, github: { author: null, reviewer: null } },
      runner: noShell.runner,
      issueNumber: 53,
      runId: "noput1",
      platform: "darwin",
      localHome: "/Users/localuser",
      localUser: "localuser",
      env: {},
      timings: FAST_TIMINGS,
      stateDir,
    });

    expect(noShellReport.hosts[0].operations.put.status).toBe("not_possible");
    expect(noShellReport.hosts[0].operations.put.ok).toBe(false);
    expect(noShell.servers.get("local").files.size).toBe(0);
    expect(noShellReport.hosts[0].cleanup.verified).toBe(true);
    });
  });

  test("close fails when post-close inspection fails and keeps still-live session tracked", async () => {
    await withTempStateDir(async (stateDir) => {
    let closeLsFailed = false;
    const fake = createFakeRexCluster({
      hosts: {
        local: {
          rexVersion: "1.0.1",
          apiRevision: 31,
          instanceId: "inst-ctrl",
          account: "localuser",
          homeDir: "/Users/localuser",
        },
      },
      onRun: async ({ rest, srv, next }) => {
        if (rest[0] === "kill" && srv.sessions.get(rest[1])?.label?.includes("cls-s") && !closeLsFailed) {
          return { code: 0, stdout: "", stderr: "", durationMs: 2, timedOut: false };
        }
        if (
          rest[0] === "ls" &&
          !closeLsFailed &&
          [...srv.sessions.values()].some((s) => s.label?.includes("cls-s"))
        ) {
          closeLsFailed = true;
          return { code: 1, stdout: "", stderr: "ls failed during close check", durationMs: 2, timedOut: false };
        }
        return next();
      },
    });

    const report = await runProbe({
      config: { hosts: {}, parity: { repo: null }, github: { author: null, reviewer: null } },
      runner: fake.runner,
      issueNumber: 53,
      runId: "clsbad",
      platform: "darwin",
      localHome: "/Users/localuser",
      localUser: "localuser",
      env: {},
      timings: FAST_TIMINGS,
      stateDir,
    });

    expect(closeLsFailed).toBe(true);
    expect(report.hosts[0].operations.close.ok).toBe(false);
    expect(report.hosts[0].operations.close.data.session).toBe(false);
    expect(report.hosts[0].cleanup.verified).toBe(true);
    expect(fake.servers.get("local").sessions.size).toBe(0);
    });
  });

  test("adopt and find report the fallback command when target.resolve fails", async () => {
    await withTempStateDir(async (stateDir) => {
    const fake = createFakeRexCluster({
      hosts: {
        local: {
          rexVersion: "1.0.1",
          apiRevision: 31,
          instanceId: "inst-ctrl",
          account: "localuser",
          homeDir: "/Users/localuser",
          targetResolveFails: true,
          preExistingSession: {
            sessionId: "sess-pre",
            label: "existing-sess",
            windowId: "win-pre",
            windowLabel: "unique-pre-tab",
            blockId: "blk-pre",
          },
        },
      },
    });

    const report = await runProbe({
      config: { hosts: {}, parity: { repo: null }, github: { author: null, reviewer: null } },
      runner: fake.runner,
      issueNumber: 53,
      runId: "fallbk",
      platform: "darwin",
      localHome: "/Users/localuser",
      localUser: "localuser",
      env: {},
      timings: FAST_TIMINGS,
      stateDir,
    });

    const ctrl = report.hosts[0];
    expect(ctrl.operations.adopt.ok).toBe(true);
    expect(ctrl.operations.adopt.command).toContain("block inspect");
    expect(ctrl.operations.adopt.command).not.toContain("target.resolve");
    expect(ctrl.operations.find.ok).toBe(true);
    expect(ctrl.operations.find.data.preExistingWindowChecked).toBe(true);
    expect(ctrl.operations.find.data.preExistingWindowOk).toBe(true);
    expect(ctrl.operations.find.command).toContain("ls --json");
    expect(ctrl.operations.find.command).not.toContain("target.resolve");
    });
  });

  test("isCurrent requires live block verification when REX_BLOCK is set and fails on missing or bogus location", async () => {
    await withTempStateDir(async (stateDir) => {
    const missingLoc = createFakeRexCluster({
      hosts: {
        local: {
          rexVersion: "1.0.1",
          apiRevision: 31,
          instanceId: "inst-ctrl",
          account: "localuser",
          homeDir: "/Users/localuser",
          callerLocation: null,
        },
      },
    });
    const missingRes = await runProbe({
      config: { hosts: {}, parity: { repo: null }, github: { author: null, reviewer: null } },
      runner: missingLoc.runner,
      issueNumber: 53,
      runId: "cur111",
      platform: "darwin",
      localHome: "/Users/localuser",
      localUser: "localuser",
      env: { REX_BLOCK: "blk-caller" },
      timings: FAST_TIMINGS,
      stateDir,
    });
    expect(missingRes.hosts[0].operations.isCurrent.ok).toBe(false);
    expect(missingRes.hosts[0].operations.isCurrent.detail).not.toContain("REX_BLOCK unset");

    const bogusLoc = createFakeRexCluster({
      hosts: {
        local: {
          rexVersion: "1.0.1",
          apiRevision: 31,
          instanceId: "inst-ctrl",
          account: "localuser",
          homeDir: "/Users/localuser",
          callerLocation: { session_id: "sess-ghost", window_id: "win-ghost", block_id: "blk-ghost" },
        },
      },
    });
    const bogusRes = await runProbe({
      config: { hosts: {}, parity: { repo: null }, github: { author: null, reviewer: null } },
      runner: bogusLoc.runner,
      issueNumber: 53,
      runId: "cur222",
      platform: "darwin",
      localHome: "/Users/localuser",
      localUser: "localuser",
      env: { REX_BLOCK: "blk-ghost" },
      timings: FAST_TIMINGS,
      stateDir,
    });
    expect(bogusRes.hosts[0].operations.isCurrent.ok).toBe(false);
    expect(bogusRes.hosts[0].operations.isCurrent.data.liveBlockVerified).toBe(false);

    const liveLoc = createFakeRexCluster({
      hosts: {
        local: {
          rexVersion: "1.0.1",
          apiRevision: 31,
          instanceId: "inst-ctrl",
          account: "localuser",
          homeDir: "/Users/localuser",
          preExistingSession: {
            sessionId: "sess-caller",
            label: "caller-session",
            windowId: "win-caller",
            windowLabel: "caller-tab",
            blockId: "blk-caller",
          },
          callerLocation: {
            session_id: "sess-caller",
            window_id: "win-caller",
            block_id: "blk-caller",
          },
        },
      },
    });
    const liveRes = await runProbe({
      config: { hosts: {}, parity: { repo: null }, github: { author: null, reviewer: null } },
      runner: liveLoc.runner,
      issueNumber: 53,
      runId: "cur333",
      platform: "darwin",
      localHome: "/Users/localuser",
      localUser: "localuser",
      env: { REX_BLOCK: "blk-caller" },
      timings: FAST_TIMINGS,
      stateDir,
    });
    expect(liveRes.hosts[0].operations.isCurrent.ok).toBe(true);
    expect(liveRes.hosts[0].operations.isCurrent.data.liveBlockVerified).toBe(true);
    expect(liveRes.hosts[0].operations.isCurrent.data.ownIsCurrent).toBe(true);
    });
  });

  test("open fails when a background window steals focus and verifies all six variants", async () => {
    await withTempStateDir(async (stateDir) => {
    const fake = createFakeRexCluster({
      hosts: {
        local: {
          rexVersion: "1.0.1",
          apiRevision: 31,
          instanceId: "inst-ctrl",
          account: "localuser",
          homeDir: "/Users/localuser",
          stealBgFocus: true,
        },
      },
    });

    const report = await runProbe({
      config: { hosts: {}, parity: { repo: null }, github: { author: null, reviewer: null } },
      runner: fake.runner,
      issueNumber: 53,
      runId: "bgstea",
      platform: "darwin",
      localHome: "/Users/localuser",
      localUser: "localuser",
      env: {},
      timings: FAST_TIMINGS,
      stateDir,
    });

    const openOp = report.hosts[0].operations.open;
    expect(openOp.ok).toBe(false);
    expect(openOp.data.windowOnePaneFocus).toBe(true);
    expect(openOp.data.windowOnePaneBg).toBe(true);
    expect(openOp.data.windowTwoPanesFocus).toBe(true);
    expect(openOp.data.windowTwoPanesBg).toBe(false);
    expect(openOp.data.sessionOnePaneCreated).toBe(true);
    expect(openOp.data.sessionTwoPanesCreated).toBe(true);
    expect(openOp.data.sessionFrontRequiresClient).toBeUndefined();
    });
  });

  test("epoch fallback reads server.status twice, status flags missing timestamps, and keys accepts Windows Ctrl-C exit code", async () => {
    await withTempStateDir(async (stateDir) => {
    const cfg = parseLaneConfig(
      "hosts:\n  box-win: { os: windows, projects: C:/Users/testuser/src, rex: box-win }\n",
    );
    const fake = createFakeRexCluster({
      hosts: {
        local: {
          rexVersion: "1.0.1",
          apiRevision: 31,
          omitWhoamiInstanceId: true,
          serverStatusSequence: ["inst-1", "inst-2"],
          omitStatusTimestamps: true,
          account: "localuser",
          homeDir: "/Users/localuser",
        },
        "box-win": {
          rexVersion: "1.0.1",
          apiRevision: 31,
          instanceId: "inst-win",
          account: "testuser",
          homeDir: "C:/Users/testuser",
          windowsCtrlC: true,
        },
      },
    });

    const report = await runProbe({
      config: cfg,
      runner: fake.runner,
      issueNumber: 53,
      runId: "consid",
      platform: "darwin",
      localHome: "/Users/localuser",
      localUser: "localuser",
      env: {},
      timings: FAST_TIMINGS,
      stateDir,
    });

    const ctrl = report.hosts[0];
    expect(ctrl.operations.epoch.ok).toBe(false);
    expect(ctrl.operations.epoch.command).toContain("server.status");
    expect(ctrl.operations.status.ok).toBe(false);
    expect(ctrl.operations.status.status).toBe("partial");
    expect(ctrl.operations.status.data.timestampsPresent).toBe(false);
    expect(ctrl.operations.status.data.changedAtVsActiveAt.repeatMovesUpdatedAt).toBeNull();
    expect(ctrl.operations.status.data.changedAtVsActiveAt.typingMovesUpdatedAt).toBeNull();

    const win = report.hosts[1];
    expect(win.operations.keys.ok).toBe(true);
    expect(win.operations.keys.data.exitCode).toBe(3221225786);
    });
  });

  test("SIGTERM mid-run kills created probe sessions in cleanup before exiting with 143", async () => {
    const dir = mkdtempSync(join(tmpdir(), "probe-53-sigterm-"));
    try {
      const markerPath = join(dir, "state.json");
      const harnessPath = join(dir, "sigterm-harness.mjs");
      writeFileSync(
        harnessPath,
        [
          `import { writeFileSync } from "node:fs";`,
          `import { runProbe } from ${JSON.stringify(probeToolPath)};`,
          `const sessions = new Map();`,
          `const markerPath = ${JSON.stringify(markerPath)};`,
          `const runner = {`,
          `  async run(args, opts = {}) {`,
          `    const cmd = args[0];`,
          `    if (cmd === "whoami") return { code: 0, stdout: JSON.stringify({ rex_version: "1.0.1", api_revision: 31, instance_id: "i1", account: "u", log_path: "/Users/u/rex.log" }), stderr: "", durationMs: 1, timedOut: false };`,
          `    if (cmd === "ls") return { code: 0, stdout: JSON.stringify([...sessions.entries()].map(([session_id, label]) => ({ session_id, label }))), stderr: "", durationMs: 1, timedOut: false };`,
          `    if (cmd === "new") {`,
          `      const sid = "sess-sig-1";`,
          `      sessions.set(sid, args[1]);`,
          `      writeFileSync(markerPath, JSON.stringify({ phase: "created", sessions: [...sessions.keys()] }));`,
          `      return { code: 0, stdout: JSON.stringify({ session_id: sid, label: args[1] }), stderr: "", durationMs: 1, timedOut: false };`,
          `    }`,
          `    if (cmd === "kill") {`,
          `      sessions.delete(args[1]);`,
          `      writeFileSync(markerPath, JSON.stringify({ phase: "killed", sessions: [...sessions.keys()] }));`,
          `      return { code: 0, stdout: "", stderr: "", durationMs: 1, timedOut: false };`,
          `    }`,
          `    return await new Promise((resolve, reject) => {`,
          `      const timer = setTimeout(() => resolve({ code: 0, stdout: "{}", stderr: "", durationMs: 1, timedOut: false }), 10000);`,
          `      if (opts.signal) {`,
          `        opts.signal.addEventListener("abort", () => { clearTimeout(timer); const e = new Error("aborted"); e.name = "AbortError"; reject(e); }, { once: true });`,
          `      }`,
          `    });`,
          `  },`,
          `  spawnStreaming() { return { onLine() {}, onClose() {}, kill() {} }; },`,
          `};`,
          `try {`,
          `  await runProbe({`,
          `    config: { hosts: {}, parity: { repo: null }, github: { author: null, reviewer: null } },`,
          `    runner,`,
          `    issueNumber: 53,`,
          `    runId: "sig123",`,
          `    platform: "darwin",`,
          `    localHome: "/Users/u",`,
          `    localUser: "u",`,
          `    env: {},`,
          `    stateDir: ${JSON.stringify(dir)},`,
          `  });`,
          `} catch (err) {`,
          `  if (err?.name === "AbortError") process.exit(err.exitCode ?? 143);`,
          `  throw err;`,
          `}`,
        ].join("\n"),
        "utf8",
      );

      const child = spawn("bun", [harnessPath], { stdio: ["ignore", "pipe", "pipe"] });
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        try {
          const state = JSON.parse(readFileSync(markerPath, "utf8"));
          if (state.phase === "created") break;
        } catch {}
        await new Promise((r) => setTimeout(r, 25));
      }
      child.kill("SIGTERM");

      const exitCode = await new Promise((resolveExit) => {
        child.on("close", (code) => resolveExit(code));
      });
      const finalState = JSON.parse(readFileSync(markerPath, "utf8"));
      expect(exitCode).toBe(143);
      expect(finalState.phase).toBe("killed");
      expect(finalState.sessions).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Round 3 verification regressions", () => {
  test("put keeps remote path tracked after non-zero rex cp so cleanup removes or reports landed files", async () => {
    await withTempStateDir(async (stateDir) => {
    const cleanedFake = createFakeRexCluster({
      hosts: {
        local: {
          rexVersion: "1.0.1",
          apiRevision: 31,
          instanceId: "inst-ctrl",
          account: "localuser",
          homeDir: "/Users/localuser",
        },
      },
      onRun: async ({ rest, next }) => {
        if (rest[0] === "cp") {
          await next();
          return { code: 1, stdout: "", stderr: "timed out after writing remote file", durationMs: 5, timedOut: true };
        }
        return next();
      },
    });

    const cleanedReport = await runProbe({
      config: { hosts: {}, parity: { repo: null }, github: { author: null, reviewer: null } },
      runner: cleanedFake.runner,
      issueNumber: 53,
      runId: "cpcln1",
      platform: "darwin",
      localHome: "/Users/localuser",
      localUser: "localuser",
      env: {},
      timings: FAST_TIMINGS,
      stateDir,
    });

    expect(cleanedReport.hosts[0].operations.put.ok).toBe(false);
    expect(cleanedFake.servers.get("local").files.size).toBe(0);
    expect(cleanedReport.hosts[0].cleanup.verified).toBe(true);
    expect(cleanedReport.hosts[0].cleanup.remainingFiles).toEqual([]);

    const leakedFake = createFakeRexCluster({
      hosts: {
        local: {
          rexVersion: "1.0.1",
          apiRevision: 31,
          instanceId: "inst-ctrl",
          account: "localuser",
          homeDir: "/Users/localuser",
        },
      },
      onRun: async ({ rest, next }) => {
        if (rest[0] === "cp") {
          await next();
          return { code: 1, stdout: "", stderr: "timed out after writing remote file", durationMs: 5, timedOut: true };
        }
        if (rest[0] === "api" && rest[4] === "session.new_block" && String(rest[5] ?? "").includes("rmSync")) {
          return { code: 1, stdout: "", stderr: "rm block failed", durationMs: 2, timedOut: false };
        }
        return next();
      },
    });

    const leakedReport = await runProbe({
      config: { hosts: {}, parity: { repo: null }, github: { author: null, reviewer: null } },
      runner: leakedFake.runner,
      issueNumber: 53,
      runId: "cpleak",
      platform: "darwin",
      localHome: "/Users/localuser",
      localUser: "localuser",
      env: {},
      timings: FAST_TIMINGS,
      stateDir,
    });

    expect(leakedReport.hosts[0].operations.put.ok).toBe(false);
    expect(leakedFake.servers.get("local").files.size).toBe(1);
    expect(leakedReport.hosts[0].cleanup.verified).toBe(false);
    expect(leakedReport.hosts[0].cleanup.remainingFiles.some((f) => f.includes("probe-53-cpleak-put.txt"))).toBe(true);
    });
  });

  test("closed-vocabulary report preserves operation names and fixed commands when window labels or host keys match operation names", async () => {
    await withTempStateDir(async (stateDir) => {
    const cfg = parseLaneConfig(
      "hosts:\n  Status: { os: linux, projects: /srv/work, rex: Status }\n",
    );
    const fake = createFakeRexCluster({
      hosts: {
        local: {
          rexVersion: "1.0.1",
          apiRevision: 31,
          instanceId: "inst-ctrl",
          account: "localuser",
          homeDir: "/Users/localuser",
          preExistingSession: {
            sessionId: "sess-pre",
            label: "existing-sess",
            windowId: "win-pre",
            windowLabel: "watch",
            blockId: "blk-pre",
          },
        },
        Status: {
          unreachable: true,
          unreachableStderr: "cannot reach Status while inspecting watch",
        },
      },
    });

    const report = await runProbe({
      config: cfg,
      runner: fake.runner,
      issueNumber: 53,
      runId: "struct",
      platform: "darwin",
      localHome: "/Users/localuser",
      localUser: "localuser",
      env: {},
      timings: FAST_TIMINGS,
      stateDir,
    });

    expect(report.operations).toEqual([...OPERATIONS]);
    const ctrl = report.hosts[0];
    expect(ctrl.operations.watch.ok).toBe(true);
    expect(ctrl.operations.status.ok).toBe(true);
    expect(ctrl.operations.status.command).toContain("program_status");

    const lnx = report.hosts[1];
    expect(lnx.operations.available.command).toBe("rex -S <host> whoami --json");
    expect(lnx.operations.available.detail).toBe("host-unreachable");
    expect(lnx.operations.available.detail).not.toContain("Status");
    expect(lnx.operations.available.detail).not.toContain("watch");

    const md = formatMarkdownReport(report);
    expect(md).toContain("| watch | pass (");
    expect(md).toContain("| status | pass (");
    expect(md).not.toContain("| <existing-window> |");
    expect(md).not.toContain("| <host> |");
    });
  });

  test("open fails session variants when session creation changes caller location or active window", async () => {
    await withTempStateDir(async (stateDir) => {
    let stolenByNew = false;
    const fake = createFakeRexCluster({
      hosts: {
        local: {
          rexVersion: "1.0.1",
          apiRevision: 31,
          instanceId: "inst-ctrl",
          account: "localuser",
          homeDir: "/Users/localuser",
          preExistingSession: {
            sessionId: "sess-caller",
            label: "caller-sess",
            windowId: "win-caller",
            windowLabel: "caller-tab",
            blockId: "blk-caller",
          },
          callerLocation: {
            session_id: "sess-caller",
            window_id: "win-caller",
            block_id: "blk-caller",
          },
        },
      },
      onRun: async ({ rest, srv, next }) => {
        const res = await next();
        if (rest[0] === "new" && rest[1]?.includes("-sess-1")) {
          const parsed = JSON.parse(res.stdout);
          srv.spec.callerLocation = {
            session_id: parsed.session_id,
            window_id: parsed.initial_windows[0].window_id,
            block_id: parsed.initial_windows[0].block_ids[0],
          };
          stolenByNew = true;
        }
        if (rest[0] === "api" && rest[2] === "session.create") {
          for (const sess of srv.sessions.values()) {
            if (sess.label?.includes("-main")) {
              sess.active_window_id = "win-hijacked";
            }
          }
        }
        return res;
      },
    });

    const report = await runProbe({
      config: { hosts: {}, parity: { repo: null }, github: { author: null, reviewer: null } },
      runner: fake.runner,
      issueNumber: 53,
      runId: "openbg",
      platform: "darwin",
      localHome: "/Users/localuser",
      localUser: "localuser",
      env: { REX_BLOCK: "blk-caller" },
      timings: FAST_TIMINGS,
      stateDir,
    });

    expect(stolenByNew).toBe(true);
    const openOp = report.hosts[0].operations.open;
    expect(openOp.ok).toBe(false);
    expect(openOp.data.sessionOnePaneCreated).toBe(false);
    expect(openOp.data.sessionTwoPanesCreated).toBe(false);
    });
  });

  test("withholds unlearned POSIX and Windows home paths and embedded usernames on early failure when projects is outside home", async () => {
    await withTempStateDir(async (stateDir) => {
    const cfg = parseLaneConfig(
      "hosts:\n  box-lnx: { os: linux, projects: /srv/checkouts, rex: box-lnx }\n",
    );
    const fake = createFakeRexCluster({
      hosts: {
        local: {
          rexVersion: "1.0.1",
          apiRevision: 31,
          instanceId: "inst-ctrl",
          account: "localuser",
          homeDir: "/Users/localuser",
        },
        "box-lnx": {
          unreachable: true,
          unreachableStderr:
            "user hiddenuser failed reading /home/hiddenuser/.config/rex/socket, " +
            "/Users/macsecret/Library/rex, C:\\Users\\winsecret\\AppData\\rex, and C:/Users/winfwd/cfg",
        },
      },
    });

    const report = await runProbe({
      config: cfg,
      runner: fake.runner,
      issueNumber: 53,
      runId: "unlrn1",
      platform: "darwin",
      localHome: "/Users/localuser",
      localUser: "localuser",
      env: {},
      timings: FAST_TIMINGS,
      stateDir,
    });

    const lnx = report.hosts[1];
    expect(lnx.operations.available.detail).toBe("host-unreachable");
    expect(lnx.operations.available.withheldBytes).toBeGreaterThan(0);

    const combined = JSON.stringify(report) + "\n" + formatMarkdownReport(report);
    for (const secret of ["hiddenuser", "macsecret", "winsecret", "winfwd", ".config/rex/socket", "Library/rex", "AppData"]) {
      expect(combined.toLowerCase()).not.toContain(secret.toLowerCase());
    }
    });
  });
});

describe("Issue #107 non-scrubbing open, find, isCurrent, close, and cleanup regressions", () => {
  test("open reports truthful session creation flags, callerLocationChecked, and no hardcoded sessionFrontRequiresClient", async () => {
    await withTempStateDir(async (stateDir) => {
      const cfg = parseLaneConfig(
        "hosts:\n  box-lnx: { os: linux, projects: /srv/work, rex: box-lnx }\n",
      );
      const fake = createFakeRexCluster({
        hosts: {
          local: {
            rexVersion: "1.0.1",
            apiRevision: 31,
            instanceId: "inst-ctrl",
            account: "localuser",
            homeDir: "/Users/localuser",
            callerLocation: {
              session_id: "sess-caller",
              window_id: "win-caller",
              block_id: "blk-caller",
            },
            preExistingSession: {
              sessionId: "sess-caller",
              label: "caller-sess",
              windowId: "win-caller",
              windowLabel: "caller-tab",
              blockId: "blk-caller",
            },
          },
          "box-lnx": {
            rexVersion: "1.0.1",
            apiRevision: 31,
            instanceId: "inst-lnx",
            account: "remuser",
            homeDir: "/home/remuser",
            callerLocation: null,
            preExistingSession: {
              sessionId: "sess-rem",
              label: "rem-sess",
              windowId: "win-rem",
              windowLabel: "rem-tab",
              blockId: "blk-rem",
            },
          },
        },
      });

      const report = await runProbe({
        config: cfg,
        runner: fake.runner,
        issueNumber: 107,
        runId: "opn107",
        platform: "darwin",
        localHome: "/Users/localuser",
        localUser: "localuser",
        env: { REX_BLOCK: "blk-caller" },
        timings: FAST_TIMINGS,
        stateDir,
      });

      const ctrlOpen = report.hosts[0].operations.open;
      const remOpen = report.hosts[1].operations.open;

      expect(ctrlOpen.ok).toBe(true);
      expect(ctrlOpen.data.sessionOnePaneCreated).toBe(true);
      expect(ctrlOpen.data.sessionTwoPanesCreated).toBe(true);
      expect(ctrlOpen.data.callerLocationChecked).toBe(true);
      expect(ctrlOpen.data.sessionOnePaneBg).toBeUndefined();
      expect(ctrlOpen.data.sessionTwoPanesBg).toBeUndefined();
      expect(ctrlOpen.data.sessionFrontRequiresClient).toBeUndefined();
      expect(String(ctrlOpen.detail ?? "")).not.toContain("sessionFront=requires-client");

      expect(remOpen.ok).toBe(true);
      expect(remOpen.data.sessionOnePaneCreated).toBe(true);
      expect(remOpen.data.sessionTwoPanesCreated).toBe(true);
      expect(remOpen.data.callerLocationChecked).toBe(false);
      expect(remOpen.data.sessionFrontRequiresClient).toBeUndefined();
    });
  });

  test("open marks dependent background and session flags false when baseline inspect times out or caller changes tabs", async () => {
    await withTempStateDir(async (stateDir) => {
      const runWithInspectFailure = async (failOnInspectIndex) => {
        let inspectCountInOpen = 0;
        let inOpen = false;
        const fake = createFakeRexCluster({
          hosts: {
            local: {
              rexVersion: "1.0.1",
              apiRevision: 31,
              instanceId: "inst-ctrl",
              account: "localuser",
              homeDir: "/Users/localuser",
            },
          },
          onRun: async ({ rest, next }) => {
            if (rest[0] === "window" && rest[1] === "new" && rest[4]?.includes("-win-1")) {
              inOpen = true;
            }
            if (inOpen && rest[0] === "session" && rest[1] === "inspect") {
              inspectCountInOpen += 1;
              if (inspectCountInOpen === failOnInspectIndex) {
                return { code: 124, stdout: "", stderr: "timed out", durationMs: 5, timedOut: true };
              }
            }
            if (inOpen && rest[0] === "send") {
              inOpen = false;
            }
            return next();
          },
        });
        const report = await runProbe({
          config: { hosts: {}, parity: { repo: null }, github: { author: null, reviewer: null } },
          runner: fake.runner,
          issueNumber: 107,
          runId: `opnb${failOnInspectIndex}`,
          platform: "darwin",
          localHome: "/Users/localuser",
          localUser: "localuser",
          env: {},
          timings: FAST_TIMINGS,
          stateDir,
        });
        return report.hosts[0].operations.open;
      };

      const failInsp1 = await runWithInspectFailure(1);
      expect(failInsp1.ok).toBe(false);
      expect(failInsp1.data.windowOnePaneFocus).toBe(false);
      expect(failInsp1.data.windowOnePaneBg).toBe(false);

      const failInsp2Focus = await runWithInspectFailure(3);
      expect(failInsp2Focus.ok).toBe(false);
      expect(failInsp2Focus.data.windowTwoPanesFocus).toBe(false);
      expect(failInsp2Focus.data.windowTwoPanesBg).toBe(false);

      const failInsp2Bg = await runWithInspectFailure(4);
      expect(failInsp2Bg.ok).toBe(false);
      expect(failInsp2Bg.data.windowTwoPanesBg).toBe(false);
      expect(failInsp2Bg.data.sessionOnePaneCreated).toBe(false);
      expect(failInsp2Bg.data.sessionTwoPanesCreated).toBe(false);

      const tabChangeFake = createFakeRexCluster({
        hosts: {
          local: {
            rexVersion: "1.0.1",
            apiRevision: 31,
            instanceId: "inst-ctrl",
            account: "localuser",
            homeDir: "/Users/localuser",
            preExistingSession: {
              sessionId: "sess-caller",
              label: "caller-sess",
              windowId: "win-caller",
              windowLabel: "caller-tab",
              blockId: "blk-caller",
            },
            callerLocation: {
              session_id: "sess-caller",
              window_id: "win-caller",
              block_id: "blk-caller",
            },
          },
        },
        onRun: async ({ rest, srv, next }) => {
          const res = await next();
          if (rest[0] === "new" && rest[1]?.includes("-sess-1")) {
            srv.spec.callerLocation = {
              session_id: "sess-caller",
              window_id: "win-other-tab",
              block_id: "blk-caller",
            };
          }
          return res;
        },
      });
      const tabChangeReport = await runProbe({
        config: { hosts: {}, parity: { repo: null }, github: { author: null, reviewer: null } },
        runner: tabChangeFake.runner,
        issueNumber: 107,
        runId: "opntab",
        platform: "darwin",
        localHome: "/Users/localuser",
        localUser: "localuser",
        env: { REX_BLOCK: "blk-caller" },
        timings: FAST_TIMINGS,
        stateDir,
      });
      expect(tabChangeReport.hosts[0].operations.open.ok).toBe(false);
      expect(tabChangeReport.hosts[0].operations.open.data.sessionOnePaneCreated).toBe(false);
      expect(tabChangeReport.hosts[0].operations.open.data.sessionTwoPanesCreated).toBe(false);
    });
  });

  test("find fails on missing pre-existing window or discovery timeout, and names both methods when mixed", async () => {
    await withTempStateDir(async (stateDir) => {
      const noPreFake = createFakeRexCluster({
        hosts: {
          local: {
            rexVersion: "1.0.1",
            apiRevision: 31,
            instanceId: "inst-ctrl",
            account: "localuser",
            homeDir: "/Users/localuser",
          },
        },
      });
      const noPreReport = await runProbe({
        config: { hosts: {}, parity: { repo: null }, github: { author: null, reviewer: null } },
        runner: noPreFake.runner,
        issueNumber: 107,
        runId: "fndno1",
        platform: "darwin",
        localHome: "/Users/localuser",
        localUser: "localuser",
        env: {},
        timings: FAST_TIMINGS,
        stateDir,
      });
      expect(noPreReport.hosts[0].operations.find.ok).toBe(false);
      expect(noPreReport.hosts[0].operations.find.status).toBe("partial");

      let timedOutInspect = false;
      const timeoutFake = createFakeRexCluster({
        hosts: {
          local: {
            rexVersion: "1.0.1",
            apiRevision: 31,
            instanceId: "inst-ctrl",
            account: "localuser",
            homeDir: "/Users/localuser",
            preExistingSession: {
              sessionId: "sess-pre",
              label: "existing-sess",
              windowId: "win-pre",
              windowLabel: "unique-pre-tab",
              blockId: "blk-pre",
            },
          },
        },
        onRun: async ({ rest, next }) => {
          if (rest[0] === "session" && rest[1] === "inspect" && rest[2] === "sess-pre") {
            if (timedOutInspect) {
              return { code: 124, stdout: "", stderr: "discovery timed out", durationMs: 5, timedOut: true };
            }
            timedOutInspect = true;
          }
          return next();
        },
      });
      const timeoutReport = await runProbe({
        config: { hosts: {}, parity: { repo: null }, github: { author: null, reviewer: null } },
        runner: timeoutFake.runner,
        issueNumber: 107,
        runId: "fndto1",
        platform: "darwin",
        localHome: "/Users/localuser",
        localUser: "localuser",
        env: {},
        timings: FAST_TIMINGS,
        stateDir,
      });
      expect(timeoutReport.hosts[0].operations.find.ok).toBe(false);
      expect(timeoutReport.hosts[0].operations.find.status).toBe("fail");

      const mixedFake = createFakeRexCluster({
        hosts: {
          local: {
            rexVersion: "1.0.1",
            apiRevision: 31,
            instanceId: "inst-ctrl",
            account: "localuser",
            homeDir: "/Users/localuser",
            preExistingSession: {
              sessionId: "sess-pre",
              label: "existing-sess",
              windowId: "win-pre",
              windowLabel: "unique-pre-tab",
              blockId: "blk-pre",
            },
          },
        },
        onRun: async ({ rest, next }) => {
          if (rest[0] === "api" && rest[1] === "call" && rest[2] === "target.resolve") {
            const payload = JSON.parse(rest[3] ?? "{}");
            if (Array.isArray(payload.kinds) && payload.kinds.includes("window")) {
              return { code: 1, stdout: "", stderr: "window resolve unsupported", durationMs: 1, timedOut: false };
            }
          }
          return next();
        },
      });
      const mixedReport = await runProbe({
        config: { hosts: {}, parity: { repo: null }, github: { author: null, reviewer: null } },
        runner: mixedFake.runner,
        issueNumber: 107,
        runId: "fndmx1",
        platform: "darwin",
        localHome: "/Users/localuser",
        localUser: "localuser",
        env: {},
        timings: FAST_TIMINGS,
        stateDir,
      });
      const mixedFind = mixedReport.hosts[0].operations.find;
      expect(mixedFind.ok).toBe(true);
      expect(mixedFind.command).toContain("target.resolve");
      expect(mixedFind.command).toContain("session inspect --json");
      expect(mixedFind.command).not.toContain("ls --json");

      const unlabeledSessFake = createFakeRexCluster({
        hosts: {
          local: {
            rexVersion: "1.0.1",
            apiRevision: 31,
            instanceId: "inst-ctrl",
            account: "localuser",
            homeDir: "/Users/localuser",
            preExistingSession: {
              sessionId: "sess-unlabeled",
              label: "",
              windowId: "win-unlabeled",
              windowLabel: "unique-unlabeled-tab",
              blockId: "blk-unlabeled",
            },
          },
        },
      });
      const unlabeledReport = await runProbe({
        config: { hosts: {}, parity: { repo: null }, github: { author: null, reviewer: null } },
        runner: unlabeledSessFake.runner,
        issueNumber: 107,
        runId: "fndun1",
        platform: "darwin",
        localHome: "/Users/localuser",
        localUser: "localuser",
        env: {},
        timings: FAST_TIMINGS,
        stateDir,
      });
      expect(unlabeledReport.hosts[0].operations.find.ok).toBe(false);
      expect(unlabeledReport.hosts[0].operations.find.status).toBe("partial");
    });
  });

  test("isCurrent fails when REX_BLOCK is unset and whoami has a session_id without block_id", async () => {
    await withTempStateDir(async (stateDir) => {
      const fake = createFakeRexCluster({
        hosts: {
          local: {
            rexVersion: "1.0.1",
            apiRevision: 31,
            instanceId: "inst-ctrl",
            account: "localuser",
            homeDir: "/Users/localuser",
            callerLocation: {
              session_id: "sess-caller",
              window_id: "win-caller",
              block_id: null,
            },
          },
        },
      });

      const report = await runProbe({
        config: { hosts: {}, parity: { repo: null }, github: { author: null, reviewer: null } },
        runner: fake.runner,
        issueNumber: 107,
        runId: "cur107",
        platform: "darwin",
        localHome: "/Users/localuser",
        localUser: "localuser",
        env: {},
        timings: FAST_TIMINGS,
        stateDir,
      });

      expect(report.hosts[0].operations.isCurrent.ok).toBe(false);
      expect(report.hosts[0].operations.isCurrent.status).toBe("fail");
    });
  });

  test("close fails when post-close session inspect omits the windows list", async () => {
    await withTempStateDir(async (stateDir) => {
      let sawCloseWindow = false;
      const fake = createFakeRexCluster({
        hosts: {
          local: {
            rexVersion: "1.0.1",
            apiRevision: 31,
            instanceId: "inst-ctrl",
            account: "localuser",
            homeDir: "/Users/localuser",
          },
        },
        onRun: async ({ rest, srv, next }) => {
          if (rest[0] === "window" && rest[1] === "close") {
            const wid = rest[4];
            if (srv.windows.get(wid)?.label?.includes("-cls-w")) {
              sawCloseWindow = true;
            }
          }
          if (sawCloseWindow && rest[0] === "session" && rest[1] === "inspect") {
            sawCloseWindow = false;
            return {
              code: 0,
              stdout: JSON.stringify({ session_id: rest[2], label: "probe-107-clsomi-main", active_window_id: null }),
              stderr: "",
              durationMs: 2,
              timedOut: false,
            };
          }
          return next();
        },
      });

      const report = await runProbe({
        config: { hosts: {}, parity: { repo: null }, github: { author: null, reviewer: null } },
        runner: fake.runner,
        issueNumber: 107,
        runId: "clsomi",
        platform: "darwin",
        localHome: "/Users/localuser",
        localUser: "localuser",
        env: {},
        timings: FAST_TIMINGS,
        stateDir,
      });

      expect(report.hosts[0].operations.close.ok).toBe(false);
      expect(report.hosts[0].operations.close.data.window).toBe(false);
    });
  });

  test("one-pane open variants reject windows and sessions created with zero panes", async () => {
    await withTempStateDir(async (stateDir) => {
      const fake = createFakeRexCluster({
        hosts: {
          local: {
            rexVersion: "1.0.1",
            apiRevision: 31,
            instanceId: "inst-ctrl",
            account: "localuser",
            homeDir: "/Users/localuser",
          },
        },
        onRun: async ({ rest, srv, next }) => {
          const res = await next();
          if (rest[0] === "window" && rest[1] === "new" && (rest[4]?.includes("-win-1") || rest[4]?.includes("-win-bg"))) {
            const parsed = JSON.parse(res.stdout);
            const win = srv.windows.get(parsed.window_id);
            if (win) win.blockIds = [];
            parsed.block_ids = [];
            return { ...res, stdout: JSON.stringify(parsed) };
          }
          if (rest[0] === "new" && rest[1]?.includes("-sess-1")) {
            const parsed = JSON.parse(res.stdout);
            const wid = parsed.initial_windows?.[0]?.window_id;
            const win = srv.windows.get(wid);
            if (win) win.blockIds = [];
            if (parsed.initial_windows?.[0]) parsed.initial_windows[0].block_ids = [];
            return { ...res, stdout: JSON.stringify(parsed) };
          }
          return res;
        },
      });

      const report = await runProbe({
        config: { hosts: {}, parity: { repo: null }, github: { author: null, reviewer: null } },
        runner: fake.runner,
        issueNumber: 107,
        runId: "zpane1",
        platform: "darwin",
        localHome: "/Users/localuser",
        localUser: "localuser",
        env: {},
        timings: FAST_TIMINGS,
        stateDir,
      });

      const openOp = report.hosts[0].operations.open;
      expect(openOp.ok).toBe(false);
      expect(openOp.data.windowOnePaneFocus).toBe(false);
      expect(openOp.data.windowOnePaneBg).toBe(false);
      expect(openOp.data.sessionOnePaneCreated).toBe(false);
      expect(openOp.data.windowTwoPanesFocus).toBe(true);
      expect(openOp.data.windowTwoPanesBg).toBe(true);
      expect(openOp.data.sessionTwoPanesCreated).toBe(true);
    });
  });

  test("cleanup sweep retries a transient kill failure and still verifies zero leftovers", async () => {
    await withTempStateDir(async (stateDir) => {
      let droppedCreate = false;
      let failedSweepKillOnce = false;
      let orphanId = null;
      const fake = createFakeRexCluster({
        hosts: {
          local: {
            rexVersion: "1.0.1",
            apiRevision: 31,
            instanceId: "inst-ctrl",
            account: "localuser",
            homeDir: "/Users/localuser",
          },
        },
        onRun: async ({ rest, next }) => {
          if (!droppedCreate && rest[0] === "new" && rest[1]?.includes("-sess-1")) {
            droppedCreate = true;
            const created = await next();
            orphanId = JSON.parse(created.stdout).session_id;
            return { code: 1, stdout: "", stderr: "reply lost after create", durationMs: 4, timedOut: true };
          }
          if (rest[0] === "kill" && orphanId && rest[1] === orphanId && !failedSweepKillOnce) {
            failedSweepKillOnce = true;
            return { code: 1, stdout: "", stderr: "transient transport error", durationMs: 3, timedOut: false };
          }
          return next();
        },
      });

      const report = await runProbe({
        config: { hosts: {}, parity: { repo: null }, github: { author: null, reviewer: null } },
        runner: fake.runner,
        issueNumber: 107,
        runId: "swprty",
        platform: "darwin",
        localHome: "/Users/localuser",
        localUser: "localuser",
        env: {},
        timings: FAST_TIMINGS,
        stateDir,
      });

      expect(failedSweepKillOnce).toBe(true);
      expect(report.hosts[0].cleanup.verified).toBe(true);
      expect(report.hosts[0].cleanup.errors).toEqual([]);
      expect(fake.servers.get("local").sessions.size).toBe(0);
    });
  });

  test("abort with a session create still in flight settles and sweeps it or reports unverified cleanup", async () => {
    await withTempStateDir(async (stateDir) => {
      const settledAbort = new AbortController();
      const settledFake = createFakeRexCluster({
        hosts: {
          local: {
            rexVersion: "1.0.1",
            apiRevision: 31,
            instanceId: "inst-ctrl",
            account: "localuser",
            homeDir: "/Users/localuser",
          },
        },
        onRun: async ({ rest, next }) => {
          if (rest[0] === "new" && rest[1]?.includes("-sess-1")) {
            settledAbort.abort("mid-create abort");
            await new Promise((r) => setTimeout(r, 35));
            return next();
          }
          return next();
        },
      });

      const settledReport = await runProbe({
        config: { hosts: {}, parity: { repo: null }, github: { author: null, reviewer: null } },
        runner: settledFake.runner,
        issueNumber: 107,
        runId: "abset1",
        platform: "darwin",
        localHome: "/Users/localuser",
        localUser: "localuser",
        env: {},
        timings: { ...FAST_TIMINGS, abortSettleTimeoutMs: 250 },
        signal: settledAbort.signal,
        handleSignals: false,
        stateDir,
      });

      expect(settledReport.aborted).toBe(true);
      await new Promise((r) => setTimeout(r, 60));
      expect(settledFake.servers.get("local").sessions.size).toBe(0);
      expect(settledReport.hosts[0].cleanup.verified).toBe(true);

      const stuckAbort = new AbortController();
      let releaseStuck;
      let settleSignalFired = false;
      const stuckFake = createFakeRexCluster({
        hosts: {
          local: {
            rexVersion: "1.0.1",
            apiRevision: 31,
            instanceId: "inst-ctrl",
            account: "localuser",
            homeDir: "/Users/localuser",
          },
        },
        onRun: async ({ rest, opts, next }) => {
          if (rest[0] === "new" && rest[1]?.includes("-sess-1")) {
            let abortedImmediately = false;
            opts?.signal?.addEventListener(
              "abort",
              () => {
                settleSignalFired = true;
                if (releaseStuck) releaseStuck();
              },
              { once: true },
            );
            stuckAbort.abort("stuck-create abort");
            abortedImmediately = Boolean(opts?.signal?.aborted);
            expect(abortedImmediately).toBe(false);
            await new Promise((r) => {
              releaseStuck = r;
            });
            return { code: 143, stdout: "", stderr: "aborted", durationMs: 40, timedOut: false };
          }
          return next();
        },
      });

      const stuckReport = await runProbe({
        config: { hosts: {}, parity: { repo: null }, github: { author: null, reviewer: null } },
        runner: stuckFake.runner,
        issueNumber: 107,
        runId: "abstk1",
        platform: "darwin",
        localHome: "/Users/localuser",
        localUser: "localuser",
        env: {},
        timings: { ...FAST_TIMINGS, abortSettleTimeoutMs: 40 },
        signal: stuckAbort.signal,
        handleSignals: false,
        stateDir,
      });
      if (releaseStuck) releaseStuck();

      expect(stuckReport.aborted).toBe(true);
      expect(settleSignalFired).toBe(true);
      expect(stuckReport.hosts[0].cleanup.verified).toBe(false);
      expect(
        stuckReport.hosts[0].cleanup.errors.some((e) =>
          /in.?flight/i.test(typeof e === "string" ? e : JSON.stringify(e)),
        ),
      ).toBe(true);
    });
  });

  test("abort with in-flight create reports cleanup.verified false when create settles before settleInFlightCreates or exits with code 1", async () => {
    await withTempStateDir(async (stateDir) => {
      for (const [label, reply] of [
        ["settle-early-143", { code: 143, stdout: "", stderr: "terminated", durationMs: 2, timedOut: true }],
        ["settle-early-1", { code: 1, stdout: "", stderr: "connection lost", durationMs: 2, timedOut: false }],
      ]) {
        const aborter = new AbortController();
        const fake = createFakeRexCluster({
          hosts: {
            local: {
              rexVersion: "1.0.1",
              apiRevision: 31,
              instanceId: "inst-ctrl",
              account: "localuser",
              homeDir: "/Users/localuser",
            },
          },
          onRun: async ({ rest, next }) => {
            if (rest[0] === "new" && rest[1]?.includes("-sess-1")) {
              aborter.abort("SIGTERM");
              return reply;
            }
            return next();
          },
        });

        const report = await runProbe({
          config: { hosts: {}, parity: { repo: null }, github: { author: null, reviewer: null } },
          runner: fake.runner,
          issueNumber: 107,
          runId: label.slice(-6),
          platform: "darwin",
          localHome: "/Users/localuser",
          localUser: "localuser",
          env: {},
          timings: { ...FAST_TIMINGS, abortSettleTimeoutMs: 100 },
          signal: aborter.signal,
          handleSignals: false,
          stateDir,
        });

        expect(report.aborted).toBe(true);
        expect(report.hosts[0].cleanup.verified).toBe(false);
        expect(report.hosts[0].cleanup.errors.length).toBeGreaterThan(0);
      }
    });
  });

  test("open sets callerLocationChecked false with zero post-create reads and catches oscillating caller tab changes", async () => {
    await withTempStateDir(async (stateDir) => {
      let activeReads = 0;
      let inOpen = false;
      const timeoutFake = createFakeRexCluster({
        hosts: {
          local: {
            rexVersion: "1.0.1",
            apiRevision: 31,
            instanceId: "inst-ctrl",
            account: "localuser",
            homeDir: "/Users/localuser",
            preExistingSession: {
              sessionId: "sess-caller",
              label: "caller-sess",
              windowId: "win-caller",
              windowLabel: "caller-tab",
              blockId: "blk-caller",
            },
            callerLocation: {
              session_id: "sess-caller",
              window_id: "win-caller",
              block_id: "blk-caller",
            },
          },
        },
        onRun: async ({ rest, next }) => {
          if (rest[0] === "window" && rest[1] === "new" && rest[4]?.includes("-win-1")) inOpen = true;
          if (inOpen && rest[0] === "session" && rest[1] === "inspect" && ++activeReads === 4) {
            return { code: 124, stdout: "", stderr: "timed out", durationMs: 2, timedOut: true };
          }
          return next();
        },
      });
      const timeoutOpen = (
        await runProbe({
          config: { hosts: {}, parity: { repo: null }, github: { author: null, reviewer: null } },
          runner: timeoutFake.runner,
          issueNumber: 107,
          runId: "r2clc1",
          platform: "darwin",
          localHome: "/Users/localuser",
          localUser: "localuser",
          env: { REX_BLOCK: "blk-caller" },
          timings: FAST_TIMINGS,
          stateDir,
        })
      ).hosts[0].operations.open;
      expect(timeoutOpen.data.sessionOnePaneCreated).toBe(false);
      expect(timeoutOpen.data.sessionTwoPanesCreated).toBe(false);
      expect(timeoutOpen.data.callerLocationChecked).toBe(false);

      const oscFake = createFakeRexCluster({
        hosts: {
          local: {
            rexVersion: "1.0.1",
            apiRevision: 31,
            instanceId: "inst-ctrl",
            account: "localuser",
            homeDir: "/Users/localuser",
            preExistingSession: {
              sessionId: "sess-caller",
              label: "caller-sess",
              windowId: "win-caller",
              windowLabel: "caller-tab",
              blockId: "blk-caller",
            },
            callerLocation: {
              session_id: "sess-caller",
              window_id: "win-caller",
              block_id: "blk-caller",
            },
          },
        },
        onRun: async ({ rest, srv, next }) => {
          const res = await next();
          if ((rest[0] === "new" && rest[1]?.includes("-sess-1")) || (rest[0] === "api" && rest[2] === "session.create")) {
            const cur = srv.spec.callerLocation.window_id;
            srv.spec.callerLocation =
              cur === "win-caller"
                ? { session_id: "sess-caller", window_id: "win-other", block_id: "blk-other" }
                : { session_id: "sess-caller", window_id: "win-caller", block_id: "blk-caller" };
          }
          return res;
        },
      });
      const oscOpen = (
        await runProbe({
          config: { hosts: {}, parity: { repo: null }, github: { author: null, reviewer: null } },
          runner: oscFake.runner,
          issueNumber: 107,
          runId: "r2osc1",
          platform: "darwin",
          localHome: "/Users/localuser",
          localUser: "localuser",
          env: { REX_BLOCK: "blk-caller" },
          timings: FAST_TIMINGS,
          stateDir,
        })
      ).hosts[0].operations.open;
      expect(oscOpen.ok).toBe(false);
      expect(oscOpen.data.sessionOnePaneCreated).toBe(false);
      expect(oscOpen.data.sessionTwoPanesCreated).toBe(false);
    });
  });

  test("sweep retries kill on DNS 'no such host', open rejects focused_block_id-only two-pane creates, and close rejects initial_windows or missing layers", async () => {
    await withTempStateDir(async (stateDir) => {
      let orphanId = null;
      let dnsAttempts = 0;
      const dnsFake = createFakeRexCluster({
        hosts: {
          local: {
            rexVersion: "1.0.1",
            apiRevision: 31,
            instanceId: "inst-ctrl",
            account: "localuser",
            homeDir: "/Users/localuser",
          },
        },
        onRun: async ({ rest, next }) => {
          if (rest[0] === "new" && rest[1]?.includes("-sess-1")) {
            orphanId = JSON.parse((await next()).stdout).session_id;
            return { code: 124, stdout: "", stderr: "timed out", durationMs: 2, timedOut: true };
          }
          if (rest[0] === "kill" && orphanId && rest[1] === orphanId && ++dnsAttempts === 1) {
            return { code: 1, stdout: "", stderr: "lookup box-host: no such host", durationMs: 2, timedOut: false };
          }
          return next();
        },
      });
      const dnsReport = await runProbe({
        config: { hosts: {}, parity: { repo: null }, github: { author: null, reviewer: null } },
        runner: dnsFake.runner,
        issueNumber: 107,
        runId: "r2dns1",
        platform: "darwin",
        localHome: "/Users/localuser",
        localUser: "localuser",
        env: {},
        timings: FAST_TIMINGS,
        stateDir,
      });
      expect(dnsAttempts).toBe(2);
      expect(dnsReport.hosts[0].cleanup.verified).toBe(true);
      expect(dnsFake.servers.get("local").sessions.size).toBe(0);

      const sparseFake = createFakeRexCluster({
        hosts: {
          local: {
            rexVersion: "1.0.1",
            apiRevision: 31,
            instanceId: "inst-ctrl",
            account: "localuser",
            homeDir: "/Users/localuser",
          },
        },
        onRun: async ({ rest, srv, next }) => {
          const res = await next();
          const isOnePaneWin = rest[0] === "window" && rest[1] === "new" && /^probe-107-r2spr1-win-(1|bg)$/.test(rest[4] ?? "");
          const isOnePaneSess = rest[0] === "new" && rest[1] === "probe-107-r2spr1-sess-1";
          if (isOnePaneWin || isOnePaneSess) {
            const json = JSON.parse(res.stdout);
            const winObj = isOnePaneWin ? json : json.initial_windows[0];
            const actual = srv.windows.get(winObj.window_id);
            const extra = `blk-extra-${winObj.window_id}`;
            actual.blockIds.push(extra);
            srv.blocks.set(extra, { block_id: extra, session_id: actual.session_id, window_id: winObj.window_id, output: "", exitCode: null });
            winObj.focused_block_id = winObj.block_ids[0];
            delete winObj.block_ids;
            return { ...res, stdout: JSON.stringify(json) };
          }
          return res;
        },
      });
      const sparseOpen = (
        await runProbe({
          config: { hosts: {}, parity: { repo: null }, github: { author: null, reviewer: null } },
          runner: sparseFake.runner,
          issueNumber: 107,
          runId: "r2spr1",
          platform: "darwin",
          localHome: "/Users/localuser",
          localUser: "localuser",
          env: {},
          timings: FAST_TIMINGS,
          stateDir,
        })
      ).hosts[0].operations.open;
      expect(sparseOpen.data.windowOnePaneFocus).toBe(false);
      expect(sparseOpen.data.windowOnePaneBg).toBe(false);
      expect(sparseOpen.data.sessionOnePaneCreated).toBe(false);

      let clsWinId = null;
      let initialWindows = null;
      let afterBlockClose = false;
      let afterWindowClose = false;
      const closeFake = createFakeRexCluster({
        hosts: {
          local: {
            rexVersion: "1.0.1",
            apiRevision: 31,
            instanceId: "inst-ctrl",
            account: "localuser",
            homeDir: "/Users/localuser",
          },
        },
        onRun: async ({ rest, next }) => {
          if (clsWinId && rest[0] === "block" && rest[1] === "close") {
            afterBlockClose = true;
            return { code: 0, stdout: "", stderr: "", durationMs: 2, timedOut: false };
          }
          if (clsWinId && rest[0] === "window" && rest[1] === "close" && rest[4] === clsWinId) {
            afterWindowClose = true;
            return { code: 0, stdout: "", stderr: "", durationMs: 2, timedOut: false };
          }
          const res = await next();
          if (rest[0] === "new" && rest[1] === "probe-107-r2cls1-main") {
            initialWindows = JSON.parse(res.stdout).initial_windows;
          }
          if (rest[0] === "window" && rest[1] === "new" && rest[4] === "probe-107-r2cls1-cls-w") {
            clsWinId = JSON.parse(res.stdout).window_id;
          }
          if (afterBlockClose && rest[0] === "session" && rest[1] === "inspect") {
            afterBlockClose = false;
            const j = JSON.parse(res.stdout);
            for (const w of j.windows) delete w.layers;
            return { ...res, stdout: JSON.stringify(j) };
          }
          if (afterWindowClose && rest[0] === "session" && rest[1] === "inspect") {
            afterWindowClose = false;
            const j = JSON.parse(res.stdout);
            delete j.windows;
            j.initial_windows = initialWindows;
            return { ...res, stdout: JSON.stringify(j) };
          }
          return res;
        },
      });
      const closeOp = (
        await runProbe({
          config: { hosts: {}, parity: { repo: null }, github: { author: null, reviewer: null } },
          runner: closeFake.runner,
          issueNumber: 107,
          runId: "r2cls1",
          platform: "darwin",
          localHome: "/Users/localuser",
          localUser: "localuser",
          env: {},
          timings: FAST_TIMINGS,
          stateDir,
        })
      ).hosts[0].operations.close;
      expect(closeOp.ok).toBe(false);
      expect(closeOp.data.pane).toBe(false);
      expect(closeOp.data.window).toBe(false);
    });
  });

  test("open fails second session variant after lost first-create read and rejects incomplete caller whoami location", async () => {
    await withTempStateDir(async (stateDir) => {
      for (const mode of ["whoami", "inspect", "location-fields"]) {
        let variant = 0;
        let timedOut = false;
        const fake = createFakeRexCluster({
          hosts: {
            local: {
              rexVersion: "1.0.1",
              apiRevision: 31,
              instanceId: "inst-ctrl",
              account: "localuser",
              homeDir: "/Users/localuser",
              preExistingSession: {
                sessionId: "sess-caller",
                label: "caller-sess",
                windowId: "win-a",
                windowLabel: "tab-a",
                blockId: "blk-a",
              },
              callerLocation: {
                session_id: "sess-caller",
                window_id: "win-a",
                block_id: "blk-a",
              },
            },
          },
          onRun: async ({ rest, srv, next }) => {
            if (rest[0] === "new" && rest[1]?.endsWith("-sess-1")) {
              variant = 1;
              srv.spec.callerLocation = { session_id: "sess-caller", window_id: "win-b", block_id: "blk-b" };
            }
            if (rest[0] === "api" && rest[2] === "session.create") {
              variant = 2;
              srv.spec.callerLocation = { session_id: "sess-caller", window_id: "win-a", block_id: "blk-a" };
            }
            if (
              variant === 1 &&
              !timedOut &&
              ((mode === "whoami" && rest[0] === "whoami") ||
                (mode === "inspect" && rest[0] === "session" && rest[1] === "inspect"))
            ) {
              timedOut = true;
              return { code: 124, stdout: "", stderr: "timed out", durationMs: 1, timedOut: true };
            }
            const res = await next();
            if (mode === "location-fields" && rest[0] === "whoami") {
              const body = JSON.parse(res.stdout);
              body.location = { session_id: "sess-caller" };
              return { ...res, stdout: JSON.stringify(body) };
            }
            return res;
          },
        });

        const report = await runProbe({
          config: { hosts: {}, parity: { repo: null }, github: { author: null, reviewer: null } },
          runner: fake.runner,
          issueNumber: 107,
          runId: `r3op${mode.slice(0, 2)}`,
          platform: "darwin",
          localHome: "/Users/localuser",
          localUser: "localuser",
          env: {},
          timings: FAST_TIMINGS,
          stateDir,
        });

        const openOp = report.hosts[0].operations.open;
        expect(openOp.ok).toBe(false);
        expect(openOp.data.sessionOnePaneCreated).toBe(false);
        expect(openOp.data.sessionTwoPanesCreated).toBe(false);
        expect(openOp.data.callerLocationChecked).toBe(false);
      }
    });
  });

  test("sweep retries NOT_FOUND transport error, treats server-side session NOT_FOUND as already-gone, open handles layout-only and null block_ids, and find rejects initial_windows fallback", async () => {
    await withTempStateDir(async (stateDir) => {
      let orphanId = null;
      let kills = 0;
      const sweepFake = createFakeRexCluster({
        hosts: {
          local: {
            rexVersion: "1.0.1",
            apiRevision: 31,
            instanceId: "inst-ctrl",
            account: "localuser",
            homeDir: "/Users/localuser",
          },
        },
        onRun: async ({ rest, next }) => {
          if (rest[0] === "new" && rest[1]?.endsWith("-sess-1")) {
            orphanId = JSON.parse((await next()).stdout).session_id;
            return { code: 124, stdout: "", stderr: "timed out", durationMs: 1, timedOut: true };
          }
          if (rest[0] === "kill" && orphanId && rest[1] === orphanId && ++kills === 1) {
            return { code: 1, stdout: "", stderr: "NOT_FOUND: transport endpoint unavailable", durationMs: 1, timedOut: false };
          }
          return next();
        },
      });
      const sweepReport = await runProbe({
        config: { hosts: {}, parity: { repo: null }, github: { author: null, reviewer: null } },
        runner: sweepFake.runner,
        issueNumber: 107,
        runId: "r3swp1",
        platform: "darwin",
        localHome: "/Users/localuser",
        localUser: "localuser",
        env: {},
        timings: FAST_TIMINGS,
        stateDir,
      });
      expect(kills).toBe(2);
      expect(sweepReport.hosts[0].cleanup.verified).toBe(true);
      expect(sweepFake.servers.get("local").sessions.size).toBe(0);

      let goneOrphanId = null;
      let goneKillAttempts = 0;
      const alreadyGoneFake = createFakeRexCluster({
        hosts: {
          local: {
            rexVersion: "1.0.1",
            apiRevision: 31,
            instanceId: "inst-ctrl",
            account: "localuser",
            homeDir: "/Users/localuser",
          },
        },
        onRun: async ({ rest, srv, next }) => {
          if (rest[0] === "new" && rest[1]?.endsWith("-sess-1")) {
            goneOrphanId = JSON.parse((await next()).stdout).session_id;
            return { code: 124, stdout: "", stderr: "timed out", durationMs: 1, timedOut: true };
          }
          if (rest[0] === "kill" && goneOrphanId && rest[1] === goneOrphanId) {
            goneKillAttempts += 1;
            const sess = srv.sessions.get(goneOrphanId);
            if (sess) {
              for (const wid of sess.windowIds) {
                const win = srv.windows.get(wid);
                if (win) {
                  for (const bid of win.blockIds) srv.blocks.delete(bid);
                }
                srv.windows.delete(wid);
              }
              srv.sessions.delete(goneOrphanId);
            }
            return {
              code: 1,
              stdout: "",
              stderr: `NOT_FOUND: session ${goneOrphanId} not found on server`,
              durationMs: 1,
              timedOut: false,
            };
          }
          return next();
        },
      });
      const alreadyGoneReport = await runProbe({
        config: { hosts: {}, parity: { repo: null }, github: { author: null, reviewer: null } },
        runner: alreadyGoneFake.runner,
        issueNumber: 107,
        runId: "r3act6",
        platform: "darwin",
        localHome: "/Users/localuser",
        localUser: "localuser",
        env: {},
        timings: FAST_TIMINGS,
        stateDir,
      });
      expect(goneKillAttempts).toBe(1);
      expect(alreadyGoneReport.hosts[0].cleanup.verified).toBe(true);
      expect(alreadyGoneReport.hosts[0].cleanup.errors).toEqual([]);
      expect(alreadyGoneFake.servers.get("local").sessions.size).toBe(0);

      for (const [form, expectedOnePane] of [
        ["layout-only", true],
        ["null-id", false],
      ]) {
        const paneFake = createFakeRexCluster({
          hosts: {
            local: {
              rexVersion: "1.0.1",
              apiRevision: 31,
              instanceId: "inst-ctrl",
              account: "localuser",
              homeDir: "/Users/localuser",
            },
          },
          onRun: async ({ rest, srv, next }) => {
            const res = await next();
            if (rest[0] === "window" && rest[1] === "new" && rest[4]?.endsWith("-win-1")) {
              const body = JSON.parse(res.stdout);
              if (form === "layout-only") {
                delete body.block_ids;
                body.layers = [{ layer_id: "layer-only", kind: "tiled" }];
              } else {
                const win = srv.windows.get(body.window_id);
                srv.blocks.delete(win.blockIds.pop());
                body.block_ids = [null];
              }
              return { ...res, stdout: JSON.stringify(body) };
            }
            return res;
          },
        });
        const paneOpen = (
          await runProbe({
            config: { hosts: {}, parity: { repo: null }, github: { author: null, reviewer: null } },
            runner: paneFake.runner,
            issueNumber: 107,
            runId: `r3p${form.slice(0, 3)}`,
            platform: "darwin",
            localHome: "/Users/localuser",
            localUser: "localuser",
            env: {},
            timings: FAST_TIMINGS,
            stateDir,
          })
        ).hosts[0].operations.open;
        expect(paneOpen.data.windowOnePaneFocus).toBe(expectedOnePane);
      }

      let lookupFailed = false;
      let staleWin = null;
      const findFake = createFakeRexCluster({
        hosts: {
          local: {
            rexVersion: "1.0.1",
            apiRevision: 31,
            instanceId: "inst-ctrl",
            account: "localuser",
            homeDir: "/Users/localuser",
            preExistingSession: {
              sessionId: "sess-pre",
              label: "existing-sess",
              windowId: "win-pre",
              windowLabel: "unique-pre-tab",
              blockId: "blk-pre",
            },
          },
        },
        onRun: async ({ rest, srv, next }) => {
          if (rest[0] === "api" && rest[2] === "target.resolve") {
            const query = JSON.parse(rest[3]);
            if (query.scope?.session === "sess-pre" && query.kinds[0] === "window") {
              srv.windows.delete("win-pre");
              srv.sessions.get("sess-pre").windowIds = [];
              lookupFailed = true;
              return { code: 1, stdout: "", stderr: "window not found", durationMs: 1, timedOut: false };
            }
          }
          const res = await next();
          if (rest[0] === "session" && rest[1] === "inspect" && rest[2] === "sess-pre") {
            const body = JSON.parse(res.stdout);
            if (!lookupFailed) {
              staleWin = body.windows[0];
            } else {
              delete body.windows;
              body.initial_windows = [staleWin];
              return { ...res, stdout: JSON.stringify(body) };
            }
          }
          return res;
        },
      });
      const findOp = (
        await runProbe({
          config: { hosts: {}, parity: { repo: null }, github: { author: null, reviewer: null } },
          runner: findFake.runner,
          issueNumber: 107,
          runId: "r3fnd1",
          platform: "darwin",
          localHome: "/Users/localuser",
          localUser: "localuser",
          env: {},
          timings: FAST_TIMINGS,
          stateDir,
        })
      ).hosts[0].operations.find;
      expect(findOp.ok).toBe(false);
      expect(findOp.data.preExistingWindowOk).toBe(false);
    });
  });

  test("open rejects block_ids: [id, null] when 2 live panes exist on the server", async () => {
    await withTempStateDir(async (stateDir) => {
      const fake = createFakeRexCluster({
        hosts: {
          local: {
            rexVersion: "1.0.1",
            apiRevision: 31,
            instanceId: "inst-ctrl",
            account: "localuser",
            homeDir: "/Users/localuser",
          },
        },
        onRun: async ({ rest, srv, next }) => {
          const res = await next();
          if (rest[0] === "window" && rest[1] === "new" && rest[4]?.endsWith("-win-1")) {
            const body = JSON.parse(res.stdout);
            const win = srv.windows.get(body.window_id);
            const extra = `blk-extra-${body.window_id}`;
            win.blockIds.push(extra);
            srv.blocks.set(extra, {
              block_id: extra,
              session_id: win.session_id,
              window_id: body.window_id,
              output: "",
              exitCode: null,
            });
            body.block_ids = [body.block_ids[0], null];
            return { ...res, stdout: JSON.stringify(body) };
          }
          return res;
        },
      });

      const report = await runProbe({
        config: { hosts: {}, parity: { repo: null }, github: { author: null, reviewer: null } },
        runner: fake.runner,
        issueNumber: 107,
        runId: "r3act5",
        platform: "darwin",
        localHome: "/Users/localuser",
        localUser: "localuser",
        env: {},
        timings: FAST_TIMINGS,
        stateDir,
      });

      expect(report.hosts[0].operations.open.ok).toBe(false);
      expect(report.hosts[0].operations.open.data.windowOnePaneFocus).toBe(false);
    });
  });

  test("open takes a fresh baseline before session 2 and treats timedOut:true with code:0 as incomplete in open and find", async () => {
    await withTempStateDir(async (stateDir) => {
      let sawSess1PostWhoami = false;
      let sawSess1 = false;
      const freshBaselineFake = createFakeRexCluster({
        hosts: {
          local: {
            rexVersion: "1.0.1",
            apiRevision: 31,
            instanceId: "inst-ctrl",
            account: "localuser",
            homeDir: "/Users/localuser",
            preExistingSession: {
              sessionId: "sess-caller",
              label: "caller-sess",
              windowId: "win-a",
              windowLabel: "tab-a",
              blockId: "blk-a",
            },
            callerLocation: {
              session_id: "sess-caller",
              window_id: "win-a",
              block_id: "blk-a",
            },
          },
        },
        onRun: async ({ rest, srv, next }) => {
          if (rest[0] === "new" && rest[1]?.endsWith("-sess-1")) {
            sawSess1 = true;
            return next();
          }
          if (sawSess1 && !sawSess1PostWhoami && rest[0] === "whoami") {
            sawSess1PostWhoami = true;
            const res = await next();
            srv.spec.callerLocation = {
              session_id: "sess-caller",
              window_id: "win-b",
              block_id: "blk-b",
            };
            return res;
          }
          if (rest[0] === "api" && rest[2] === "session.create") {
            const res = await next();
            srv.spec.callerLocation = {
              session_id: "sess-caller",
              window_id: "win-a",
              block_id: "blk-a",
            };
            return res;
          }
          return next();
        },
      });
      const freshOpen = (
        await runProbe({
          config: { hosts: {}, parity: { repo: null }, github: { author: null, reviewer: null } },
          runner: freshBaselineFake.runner,
          issueNumber: 107,
          runId: "r3bsl2",
          platform: "darwin",
          localHome: "/Users/localuser",
          localUser: "localuser",
          env: { REX_BLOCK: "blk-a" },
          timings: FAST_TIMINGS,
          stateDir,
        })
      ).hosts[0].operations.open;
      expect(freshOpen.data.sessionOnePaneCreated).toBe(true);
      expect(freshOpen.data.sessionTwoPanesCreated).toBe(false);
      expect(freshOpen.ok).toBe(false);

      let openInOpen = false;
      let openInspectCount = 0;
      const openTimeoutZeroFake = createFakeRexCluster({
        hosts: {
          local: {
            rexVersion: "1.0.1",
            apiRevision: 31,
            instanceId: "inst-ctrl",
            account: "localuser",
            homeDir: "/Users/localuser",
          },
        },
        onRun: async ({ rest, next }) => {
          if (rest[0] === "window" && rest[1] === "new" && rest[4]?.includes("-win-1")) {
            openInOpen = true;
          }
          const res = await next();
          if (openInOpen && rest[0] === "session" && rest[1] === "inspect") {
            openInspectCount += 1;
            if (openInspectCount === 1) {
              return { ...res, code: 0, timedOut: true };
            }
          }
          return res;
        },
      });
      const openTimeoutZero = (
        await runProbe({
          config: { hosts: {}, parity: { repo: null }, github: { author: null, reviewer: null } },
          runner: openTimeoutZeroFake.runner,
          issueNumber: 107,
          runId: "r3to0o",
          platform: "darwin",
          localHome: "/Users/localuser",
          localUser: "localuser",
          env: {},
          timings: FAST_TIMINGS,
          stateDir,
        })
      ).hosts[0].operations.open;
      expect(openTimeoutZero.ok).toBe(false);
      expect(openTimeoutZero.data.windowOnePaneFocus).toBe(false);

      let findSawPreInspect = false;
      const findTimeoutZeroFake = createFakeRexCluster({
        hosts: {
          local: {
            rexVersion: "1.0.1",
            apiRevision: 31,
            instanceId: "inst-ctrl",
            account: "localuser",
            homeDir: "/Users/localuser",
            preExistingSession: {
              sessionId: "sess-pre",
              label: "existing-sess",
              windowId: "win-pre",
              windowLabel: "unique-pre-tab",
              blockId: "blk-pre",
            },
          },
        },
        onRun: async ({ rest, next }) => {
          const res = await next();
          if (rest[0] === "session" && rest[1] === "inspect" && rest[2] === "sess-pre") {
            if (findSawPreInspect) {
              return { ...res, code: 0, timedOut: true };
            }
            findSawPreInspect = true;
          }
          return res;
        },
      });
      const findTimeoutZero = (
        await runProbe({
          config: { hosts: {}, parity: { repo: null }, github: { author: null, reviewer: null } },
          runner: findTimeoutZeroFake.runner,
          issueNumber: 107,
          runId: "r3to0f",
          platform: "darwin",
          localHome: "/Users/localuser",
          localUser: "localuser",
          env: {},
          timings: FAST_TIMINGS,
          stateDir,
        })
      ).hosts[0].operations.find;
      expect(findTimeoutZero.ok).toBe(false);
      expect(findTimeoutZero.status).toBe("fail");
    });
  });
});

function findDisallowedReportStrings(report, { allowedRoleNames = [] } = {}) {
  const closedSet = new Set([
    ...OPERATIONS,
    ...(rexModule.OP_STATUSES ?? []),
    ...(rexModule.FAILURE_KINDS ?? []),
    ...(rexModule.DETAIL_CODES ?? []),
    ...(rexModule.VALID_OS ?? ["macos", "linux", "windows"]),
    ...(rexModule.NODE_BIN_SOURCES ?? []),
    ...(rexModule.ENV_MODES ?? []),
    ...(rexModule.WATCH_STATES ?? []),
    ...(rexModule.ADOPT_METHODS ?? []),
    ...(rexModule.FIND_METHODS ?? []),
    ...(rexModule.GH_AUTH_STORES ?? []),
    ...(rexModule.GH_AUTH_PROTOCOLS ?? []),
    ...(rexModule.SERVER_CLOCK_FIELDS ?? []),
    ...(rexModule.CLEANUP_ERROR_KINDS ?? []),
    "untracked-probe-session",
    "node",
    "bun",
    "sh",
  ]);
  const roleSet = new Set(allowedRoleNames);
  const rolePattern = /^the (?:controller|(?:Linux|macOS|Windows) host(?: #\d+)?)$/;
  const isoTimestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
  const probePrefix = `probe-${report?.issue}-`;
  const commandTemplatePattern =
    /^(?:-|rex(?:\s+-S\s+<host>)?\s+[^<]*(?:<(?:host|session|block|window|local|remote|existing|text)>[^<]*)*)(?:\s+\/\s+rex(?:\s+-S\s+<host>)?\s+[^<]*(?:<(?:host|session|block|window|local|remote|existing|text)>[^<]*)*)*$/;
  const rawLogRelPattern = /^lane-probe\/rex-issue-[A-Za-z0-9._-]+\.jsonl$/;

  const disallowed = [];

  function isAllowedString(value, path) {
    if (value === report?.tool && value === "tools/lane-probe/rex.mjs") return true;
    if (isoTimestampPattern.test(value)) return true;
    if (value === report?.runId) return true;
    if (value.startsWith(probePrefix)) return true;
    if (report?.rawLog?.relativePath && value === report.rawLog.relativePath && rawLogRelPattern.test(value)) {
      return true;
    }
    if (path.endsWith(".command") && commandTemplatePattern.test(value)) return true;
    if (closedSet.has(value)) return true;
    if (roleSet.has(value) || rolePattern.test(value)) return true;
    return false;
  }

  function walk(node, path) {
    if (typeof node === "string") {
      if (!isAllowedString(node, path)) {
        disallowed.push({ path, value: node });
      }
      return;
    }
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) {
        walk(node[i], `${path}[${i}]`);
      }
      return;
    }
    if (node && typeof node === "object") {
      for (const [k, v] of Object.entries(node)) {
        walk(v, path ? `${path}.${k}` : k);
      }
    }
  }

  walk(report, "");
  return disallowed;
}

describe("overseer ruling: zero host text in report and doc, owner-only raw log", () => {
  test("Test A: marker-everywhere leak test across success, early-failure, mid-probe-failure, and abort paths", async () => {
    const MARKER = "HOST_SECRET_MARKER_9X7Q";

    await withTempStateDir(async (stateDir) => {
      const cfg = parseLaneConfig(
        [
          "hosts:",
          `  lnx-${MARKER}: { os: linux, projects: /srv/${MARKER}/work, rex: lnx-${MARKER} }`,
          `  win-${MARKER}: { os: windows, projects: D:/${MARKER}/work, rex: win-${MARKER} }`,
          `parity:`,
          `  repo: org-${MARKER}/repo-${MARKER}`,
        ].join("\n"),
      );

      const successFake = createFakeRexCluster({
        hosts: {
          local: {
            rexVersion: `1.0.1+${MARKER}`,
            apiRevision: 31,
            instanceId: `inst-ctrl-${MARKER}`,
            account: `ctrl-${MARKER}`,
            homeDir: `/Users/ctrl-${MARKER}`,
            nodeExecPath: `/opt/${MARKER}/bin/node`,
            tailscale: { dns_name: `${MARKER}.tail.ts.net` },
            callerLocation: {
              session_id: `sess-caller-${MARKER}`,
              window_id: `win-caller-${MARKER}`,
              block_id: `blk-caller-${MARKER}`,
            },
            preExistingSession: {
              sessionId: `sess-caller-${MARKER}`,
              label: `caller-sess-${MARKER}`,
              windowId: `win-caller-${MARKER}`,
              windowLabel: `caller-tab-${MARKER}`,
              blockId: `blk-caller-${MARKER}`,
            },
          },
          [`lnx-${MARKER}`]: {
            rexVersion: `1.0.2+${MARKER}`,
            apiRevision: 31,
            instanceId: `inst-lnx-${MARKER}`,
            account: `lnxuser-${MARKER}`,
            homeDir: `/home/lnxuser-${MARKER}`,
            nodeExecPath: `/usr/local/${MARKER}/bin/node`,
            preExistingSession: {
              sessionId: `sess-lnx-${MARKER}`,
              label: `lnx-sess-${MARKER}`,
              windowId: `win-lnx-${MARKER}`,
              windowLabel: `lnx-tab-${MARKER}`,
              blockId: `blk-lnx-${MARKER}`,
            },
          },
          [`win-${MARKER}`]: {
            rexVersion: `1.0.3+${MARKER}`,
            apiRevision: 31,
            instanceId: `inst-win-${MARKER}`,
            account: `winuser-${MARKER}`,
            homeDir: `C:\\Users\\winuser-${MARKER}`,
            nodeExecPath: `C:\\Tools\\${MARKER}\\node.exe`,
            windowsCtrlC: true,
            preExistingSession: {
              sessionId: `sess-win-${MARKER}`,
              label: `win-sess-${MARKER}`,
              windowId: `win-win-${MARKER}`,
              windowLabel: `win-tab-${MARKER}`,
              blockId: `blk-win-${MARKER}`,
            },
          },
        },
        onRun: async ({ rest, next }) => {
          const res = await next();
          if (rest[0] === "block" && rest[1] === "call") {
            const method = rest[6];
            if (method === "com.superlogical.terminal.title") {
              return { ...res, stdout: JSON.stringify({ title: `probe-107-title-${MARKER}` }) };
            }
            if (method === "com.superlogical.terminal.process") {
              const parsed = JSON.parse(res.stdout);
              if (parsed.foreground) {
                parsed.foreground = {
                  ...parsed.foreground,
                  name: `node-${MARKER}`,
                  argv0: `/opt/${MARKER}/bin/node`,
                  script: `/srv/${MARKER}/app.mjs`,
                };
              }
              return { ...res, stdout: JSON.stringify(parsed) };
            }
            if (method === "com.superlogical.terminal.program_status") {
              const parsed = JSON.parse(res.stdout);
              parsed.now = `2026-12-08T10:00:05Z-${MARKER}`;
              if (Array.isArray(parsed.records)) {
                parsed.records = parsed.records.map((r) => ({
                  ...r,
                  updated_at: r.updated_at ? `${r.updated_at}-${MARKER}` : undefined,
                  owner: r.owner ? { ...r.owner, name: `node-${MARKER}` } : undefined,
                }));
              }
              return { ...res, stdout: JSON.stringify(parsed) };
            }
          }
          if (rest[0] === "capture" && res.code === 0) {
            if (
              res.stdout.includes("v22.12.0") ||
              res.stdout.includes("git version") ||
              res.stdout.includes("gh version") ||
              res.stdout.includes("Logged in to github.com") ||
              res.stdout.includes("HEAD")
            ) {
              return { ...res, stdout: `${res.stdout.trim()} ${MARKER}\n`, stderr: `warn ${MARKER}` };
            }
          }
          return { ...res, stderr: res.stderr || `diag-${MARKER}` };
        },
      });

      const origSpawnStreaming = successFake.runner.spawnStreaming.bind(successFake.runner);
      const markerRunner = {
        ...successFake.runner,
        spawnStreaming(args) {
          const handle = origSpawnStreaming(args);
          return {
            ...handle,
            onLine(fn) {
              handle.onLine((line) => {
                fn(
                  JSON.stringify({
                    type: "session_event",
                    payload: {
                      event: {
                        type: "block_event",
                        payload: {
                          name: "program_status_changed",
                          payload: { record: { state: `custom-${MARKER}` } },
                        },
                      },
                    },
                  }),
                );
                fn(line);
              });
            },
          };
        },
      };

      const successReport = await runProbe({
        config: cfg,
        runner: markerRunner,
        issueNumber: 107,
        runId: "mrk001",
        platform: "darwin",
        localHome: `/Users/ctrl-${MARKER}`,
        localUser: `ctrl-${MARKER}`,
        env: { REX_BLOCK: `blk-caller-${MARKER}` },
        timings: FAST_TIMINGS,
        stateDir,
      });

      const successJson = JSON.stringify(successReport);
      const successMd = formatMarkdownReport(successReport);
      expect(successJson).not.toContain(MARKER);
      expect(successMd).not.toContain(MARKER);

      for (const host of successReport.hosts) {
        const statusOp = host.operations.status;
        expect(statusOp.data?.title?.expected).toBeDefined();
        expect(statusOp.data?.title?.observed).toBeUndefined();
        expect(statusOp.data?.app?.expected).toBeDefined();
        expect(statusOp.data?.app?.observed).toBeUndefined();
      }

      const earlyFake = createFakeRexCluster({
        hosts: {
          local: {
            unreachable: true,
            unreachableStderr: `C:\\Users\\Jane Doe\\${MARKER} and /home/jörg/${MARKER} failed whoami`,
          },
          [`lnx-${MARKER}`]: {
            unreachable: true,
            unreachableStderr: `cannot dial lnx-${MARKER} for /Users/naïve/${MARKER}`,
          },
          [`win-${MARKER}`]: {
            unreachable: true,
            unreachableStderr: `auth failed for ${MARKER} at C:/Users/Jane Doe/${MARKER}`,
          },
        },
      });
      const earlyReport = await runProbe({
        config: cfg,
        runner: earlyFake.runner,
        issueNumber: 107,
        runId: "mrk002",
        platform: "darwin",
        localHome: `/Users/ctrl-${MARKER}`,
        localUser: `ctrl-${MARKER}`,
        env: {},
        timings: FAST_TIMINGS,
        stateDir,
      });
      expect(JSON.stringify(earlyReport)).not.toContain(MARKER);
      expect(formatMarkdownReport(earlyReport)).not.toContain(MARKER);
      expect(JSON.stringify(earlyReport)).not.toContain("Jane Doe");
      expect(JSON.stringify(earlyReport)).not.toContain("jörg");

      const midFailFake = createFakeRexCluster({
        hosts: {
          local: {
            rexVersion: `1.0.1+${MARKER}`,
            apiRevision: 31,
            instanceId: `inst-ctrl-${MARKER}`,
            account: `ctrl-${MARKER}`,
            homeDir: `/Users/ctrl-${MARKER}`,
          },
          [`lnx-${MARKER}`]: {
            rexVersion: `1.0.1+${MARKER}`,
            apiRevision: 31,
            instanceId: `inst-lnx-${MARKER}`,
            account: `lnxuser-${MARKER}`,
            homeDir: `/home/lnxuser-${MARKER}`,
          },
        },
        onRun: async ({ hostKey, rest, next }) => {
          if (hostKey === "local" && rest[0] === "cp") {
            return { code: 1, stdout: `out ${MARKER}`, stderr: `cp failed on ${MARKER}`, durationMs: 2, timedOut: false };
          }
          if (hostKey === "local" && rest[0] === "wait") {
            const res = await next();
            if (rest[3]) {
              return { ...res, stdout: JSON.stringify({ exit_code: `NON_NUMERIC_${MARKER}` }) };
            }
          }
          if (hostKey === "local" && rest[0] === "kill") {
            return { code: 1, stdout: "", stderr: `kill failed for session ${rest[1]} ${MARKER}`, durationMs: 2, timedOut: false };
          }
          if (hostKey === `lnx-${MARKER}` && rest[0] === "split") {
            throw new Error(`exploded split on ${MARKER}`);
          }
          return next();
        },
      });
      const midFailCfg = parseLaneConfig(
        `hosts:\n  lnx-${MARKER}: { os: linux, projects: /srv/${MARKER}/work, rex: lnx-${MARKER} }\n`,
      );
      const midFailReport = await runProbe({
        config: midFailCfg,
        runner: midFailFake.runner,
        issueNumber: 107,
        runId: "mrk003",
        platform: "darwin",
        localHome: `/Users/ctrl-${MARKER}`,
        localUser: `ctrl-${MARKER}`,
        env: {},
        timings: FAST_TIMINGS,
        stateDir,
      });
      expect(JSON.stringify(midFailReport)).not.toContain(MARKER);
      expect(formatMarkdownReport(midFailReport)).not.toContain(MARKER);

      const aborter = new AbortController();
      const abortFake = createFakeRexCluster({
        hosts: {
          local: {
            rexVersion: `1.0.1+${MARKER}`,
            apiRevision: 31,
            instanceId: `inst-ctrl-${MARKER}`,
            account: `ctrl-${MARKER}`,
            homeDir: `/Users/ctrl-${MARKER}`,
          },
        },
        onRun: async ({ rest, next }) => {
          if (rest[0] === "new" && rest[1]?.includes("-sess-1")) {
            aborter.abort(`abort-reason-${MARKER}`);
            return { code: 143, stdout: `partial ${MARKER}`, stderr: `aborted ${MARKER}`, durationMs: 5, timedOut: true };
          }
          return next();
        },
      });
      const abortReport = await runProbe({
        config: { hosts: {}, parity: { repo: null }, github: { author: null, reviewer: null } },
        runner: abortFake.runner,
        issueNumber: 107,
        runId: "mrk004",
        platform: "darwin",
        localHome: `/Users/ctrl-${MARKER}`,
        localUser: `ctrl-${MARKER}`,
        env: {},
        timings: { ...FAST_TIMINGS, abortSettleTimeoutMs: 50 },
        signal: aborter.signal,
        handleSignals: false,
        stateDir,
      });
      expect(JSON.stringify(abortReport)).not.toContain(MARKER);
      expect(formatMarkdownReport(abortReport)).not.toContain(MARKER);
    });
  });

  test("Test B: strict report-string allowlist accepts only closed-list codes, timestamps, probe names, and templates", async () => {
    await withTempStateDir(async (stateDir) => {
      const cfg = parseLaneConfig(
        [
          "hosts:",
          "  box-lnx: { os: linux, projects: /srv/work, rex: box-lnx }",
          "  box-win: { os: windows, projects: D:/work, rex: box-win }",
          "parity:",
          "  repo: org/repo",
        ].join("\n"),
      );
      const okFake = createFakeRexCluster({
        hosts: {
          local: {
            rexVersion: "1.0.1",
            apiRevision: 31,
            instanceId: "inst-ctrl",
            account: "localuser",
            homeDir: "/Users/localuser",
            callerLocation: { session_id: "sess-c", window_id: "win-c", block_id: "blk-c" },
            preExistingSession: {
              sessionId: "sess-c",
              label: "caller-sess",
              windowId: "win-c",
              windowLabel: "caller-tab",
              blockId: "blk-c",
            },
          },
          "box-lnx": {
            rexVersion: "1.0.1",
            apiRevision: 31,
            instanceId: "inst-lnx",
            account: "remuser",
            homeDir: "/home/remuser",
            preExistingSession: {
              sessionId: "sess-l",
              label: "lnx-sess",
              windowId: "win-l",
              windowLabel: "lnx-tab",
              blockId: "blk-l",
            },
          },
          "box-win": {
            rexVersion: "1.0.1",
            apiRevision: 31,
            instanceId: "inst-win",
            account: "winuser",
            homeDir: "C:\\Users\\winuser",
            windowsCtrlC: true,
            preExistingSession: {
              sessionId: "sess-w",
              label: "win-sess",
              windowId: "win-w",
              windowLabel: "win-tab",
              blockId: "blk-w",
            },
          },
        },
      });
      const okReport = await runProbe({
        config: cfg,
        runner: okFake.runner,
        issueNumber: 107,
        runId: "alw001",
        platform: "darwin",
        localHome: "/Users/localuser",
        localUser: "localuser",
        env: { REX_BLOCK: "blk-c" },
        timings: FAST_TIMINGS,
        stateDir,
      });

      const allowedRoleNames = ["the controller", "the Linux host", "the Windows host"];
      expect(findDisallowedReportStrings(okReport, { allowedRoleNames })).toEqual([]);

      const failFake = createFakeRexCluster({
        hosts: {
          local: {
            rexVersion: "1.0.1",
            apiRevision: 31,
            instanceId: "inst-ctrl",
            account: "localuser",
            homeDir: "/Users/localuser",
          },
          "box-lnx": {
            unreachable: true,
            unreachableStderr: "connection refused to box-lnx",
          },
          "box-win": {
            unreachable: true,
            unreachableStderr: "lookup box-win: no such host",
          },
        },
        onRun: async ({ hostKey, rest, next }) => {
          if (hostKey === "local" && rest[0] === "cp") {
            return { code: 1, stdout: "", stderr: "permission denied", durationMs: 2, timedOut: false };
          }
          return next();
        },
      });
      const failReport = await runProbe({
        config: cfg,
        runner: failFake.runner,
        issueNumber: 107,
        runId: "alw002",
        platform: "darwin",
        localHome: "/Users/localuser",
        localUser: "localuser",
        env: {},
        timings: FAST_TIMINGS,
        stateDir,
      });
      expect(findDisallowedReportStrings(failReport, { allowedRoleNames })).toEqual([]);

      const tampered = {
        ...okReport,
        hosts: [
          { ...okReport.hosts[0], extraNote: "some host output" },
          ...okReport.hosts.slice(1),
        ],
      };
      const violations = findDisallowedReportStrings(tampered, { allowedRoleNames });
      expect(violations.length).toBeGreaterThan(0);
      expect(violations.some((v) => v.value === "some host output")).toBe(true);
    });
  });

  test("Test C: raw log writes withheld host text to owner-only file outside repo and stays out of markdown", async () => {
    const RAW_MARKER = "RAW_LOG_MARKER_4K8P";
    await withTempStateDir(async (tempStateDir) => {
      const cfg = parseLaneConfig(
        `hosts:\n  box-lnx: { os: linux, projects: /srv/work, rex: box-lnx }\n`,
      );
      const fake = createFakeRexCluster({
        hosts: {
          local: {
            rexVersion: `1.0.1+${RAW_MARKER}`,
            apiRevision: 31,
            instanceId: `inst-ctrl-${RAW_MARKER}`,
            account: "localuser",
            homeDir: "/Users/localuser",
          },
          "box-lnx": {
            unreachable: true,
            unreachableStderr: `dial failed: ${RAW_MARKER}`,
          },
        },
        onRun: async ({ rest, next }) => {
          const res = await next();
          if (rest[0] === "block" && rest[1] === "call" && rest[6] === "com.superlogical.terminal.title") {
            return { ...res, stdout: JSON.stringify({ title: `title-${RAW_MARKER}` }) };
          }
          return res;
        },
      });

      const report = await runProbe({
        config: cfg,
        runner: fake.runner,
        issueNumber: 107,
        runId: "raw107",
        platform: "darwin",
        localHome: "/Users/localuser",
        localUser: "localuser",
        env: {},
        timings: FAST_TIMINGS,
        stateDir: tempStateDir,
      });

      expect(report.rawLog?.exists).toBe(true);
      expect(typeof report.rawLog?.relativePath).toBe("string");
      expect(report.rawLog.relativePath.startsWith("/")).toBe(false);
      expect(/^[A-Za-z]:[\\/]/.test(report.rawLog.relativePath)).toBe(false);
      expect(report.rawLog.relativePath).not.toContain(tempStateDir);
      expect(report.rawLog.relativePath).not.toContain("/Users/localuser");
      expect(report.rawLog.withheldBytes).toBeGreaterThan(0);
      expect(report.rawLog.entryCount).toBeGreaterThan(0);

      const rawLogAbs = join(tempStateDir, report.rawLog.relativePath);
      expect(relative(repoRoot, rawLogAbs).startsWith("..")).toBe(true);
      const rawContent = readFileSync(rawLogAbs, "utf8");
      expect(rawContent).toContain(RAW_MARKER);

      if (process.platform !== "win32") {
        expect(statSync(rawLogAbs).mode & 0o777).toBe(0o600);
        expect(statSync(dirname(rawLogAbs)).mode & 0o777).toBe(0o700);
      }

      const md = formatMarkdownReport(report);
      expect(md).toContain(report.rawLog.relativePath);
      expect(md).not.toContain(RAW_MARKER);
      expect(JSON.stringify(report)).not.toContain(RAW_MARKER);
    });
  });
});

describe("PR #238 round 1 review regressions", () => {
  test("killSessionWithRetry retries on 'failed to kill session <id>: host not found' and cleans up orphan", async () => {
    await withTempStateDir(async (tempStateDir) => {
      const cfg = parseLaneConfig("hosts: {}\n");
      let orphanId = null;
      let orphanKillAttempts = 0;

      const fake = createFakeRexCluster({
        hosts: {
          local: { rexVersion: "1.0.1", apiRevision: 31, instanceId: "inst-r2-1" },
        },
        onRun: async ({ rest, next, srv }) => {
          if (rest[0] === "ls" && !orphanId) {
            const existing = [...srv.sessions.values()].find((s) => s.label.startsWith("probe-107-r2host-"));
            if (existing) {
              orphanId = "s-orphan-host-nf";
              srv.sessions.set(orphanId, {
                session_id: orphanId,
                label: "probe-107-r2host-orphan",
                windowIds: [],
                active_window_id: null,
              });
            }
          }
          if (rest[0] === "kill" && orphanId && rest[1] === orphanId) {
            orphanKillAttempts += 1;
            if (orphanKillAttempts === 1) {
              return {
                code: 1,
                stdout: "",
                stderr: `failed to kill session ${orphanId}: host not found`,
                timedOut: false,
              };
            }
          }
          return next();
        },
      });

      const report = await runProbe({
        config: cfg,
        runner: fake.runner,
        issueNumber: 107,
        runId: "r2host",
        platform: "darwin",
        env: {},
        timings: { ...FAST_TIMINGS, cleanupKillRetries: 2 },
        stateDir: tempStateDir,
      });

      const ctrl = report.hosts[0];
      expect(orphanKillAttempts).toBe(2);
      expect(ctrl.cleanup.verified).toBe(true);
      expect(ctrl.cleanup.remainingSessions).toEqual([]);
      expect(ctrl.cleanup.errors).toEqual([]);
    });
  });

  test("timedOut: true with code: 0 fails close, fails isCurrent, retries kill, and fails cleanup.verified", async () => {
    await withTempStateDir(async (tempStateDir) => {
      const cfg = parseLaneConfig("hosts: {}\n");
      let closeWinSeen = false;
      let isCurrentInspectSeen = false;
      let cleanupKillAttempts = 0;
      let verifyLsIntercepted = false;

      const fake = createFakeRexCluster({
        hosts: {
          local: {
            rexVersion: "1.0.1",
            apiRevision: 31,
            instanceId: "inst-r2-to",
            preExistingSession: {
              sessionId: "caller-sess",
              label: "existing-caller",
              windowId: "caller-win",
              windowLabel: "caller-tab",
              blockId: "caller-blk",
            },
          },
        },
        onRun: async ({ rest, next, srv }) => {
          if (rest[0] === "whoami") {
            return {
              code: 0,
              stdout: JSON.stringify({
                server: { rex_version: "1.0.1", api_revision: 31, instance_id: "inst-r2-to" },
                location: { session_id: "caller-sess", window_id: "caller-win", block_id: "caller-blk" },
              }),
              stderr: "",
              timedOut: false,
            };
          }
          if (rest[0] === "window" && rest[1] === "close") {
            closeWinSeen = true;
            const res = await next();
            return { ...res, code: 0, timedOut: true };
          }
          if (rest[0] === "block" && rest[1] === "inspect" && rest[3] === "caller-sess" && rest[4] === "caller-blk") {
            isCurrentInspectSeen = true;
            const res = await next();
            return { ...res, code: 0, timedOut: true };
          }
          if (rest[0] === "kill" && srv.sessions.has(rest[1])) {
            const sess = srv.sessions.get(rest[1]);
            if (sess?.label === "probe-107-r2to-main") {
              cleanupKillAttempts += 1;
              if (cleanupKillAttempts === 1) {
                return { code: 0, stdout: "", stderr: "", timedOut: true };
              }
            }
          }
          if (rest[0] === "ls" && cleanupKillAttempts >= 2 && !verifyLsIntercepted) {
            verifyLsIntercepted = true;
            const res = await next();
            return { ...res, code: 0, timedOut: true };
          }
          return next();
        },
      });

      const report = await runProbe({
        config: cfg,
        runner: fake.runner,
        issueNumber: 107,
        runId: "r2to",
        platform: "darwin",
        env: { REX_BLOCK: "caller-blk" },
        timings: { ...FAST_TIMINGS, cleanupKillRetries: 2 },
        stateDir: tempStateDir,
      });

      const ctrl = report.hosts[0];
      expect(closeWinSeen).toBe(true);
      expect(isCurrentInspectSeen).toBe(true);
      expect(ctrl.operations.close.ok).toBe(false);
      expect(ctrl.operations.close.data.window).toBe(false);
      expect(ctrl.operations.isCurrent.ok).toBe(false);
      expect(ctrl.operations.isCurrent.data.liveBlockVerified).toBe(false);
      expect(cleanupKillAttempts).toBe(2);
      expect(ctrl.cleanup.verified).toBe(false);
      expect(ctrl.cleanup.errors.some((e) => e.kind === "verify-ls-failed" && e.failureKind === "timeout")).toBe(true);
    });
  });

  test("isCurrent rejects partial caller location with window_id on local and remote hosts", async () => {
    await withTempStateDir(async (tempStateDir) => {
      const cfg = parseLaneConfig("hosts:\n  box-lnx:\n    os: linux\n    rex: box-lnx\n");
      const fake = createFakeRexCluster({
        hosts: {
          local: {
            rexVersion: "1.0.1",
            apiRevision: 31,
            instanceId: "inst-r2-loc",
          },
          "box-lnx": {
            rexVersion: "1.0.1",
            apiRevision: 31,
            instanceId: "inst-r2-rem",
          },
        },
        onRun: async ({ hostKey, rest, next }) => {
          if (rest[0] === "whoami") {
            return {
              code: 0,
              stdout: JSON.stringify({
                server: { rex_version: "1.0.1", api_revision: 31, instance_id: hostKey === "local" ? "inst-r2-loc" : "inst-r2-rem" },
                location: { session_id: null, window_id: hostKey === "local" ? "orphan-win-id" : "remote-win-id", block_id: null },
              }),
              stderr: "",
              timedOut: false,
            };
          }
          return next();
        },
      });

      const report = await runProbe({
        config: cfg,
        runner: fake.runner,
        issueNumber: 107,
        runId: "r2win",
        platform: "darwin",
        env: {},
        timings: FAST_TIMINGS,
        stateDir: tempStateDir,
      });

      const ctrl = report.hosts.find((h) => h.role === "the controller");
      const lnx = report.hosts.find((h) => h.role === "the Linux host");
      expect(ctrl.operations.isCurrent.ok).toBe(false);
      expect(ctrl.operations.isCurrent.data.insideRex).toBe(true);
      expect(lnx.operations.isCurrent.ok).toBe(false);
    });
  });
});
