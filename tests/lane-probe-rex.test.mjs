import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  OPERATIONS,
  assertPrefixed,
  assignHostRoles,
  buildTerminalOptions,
  createResourceTracker,
  createSanitizer,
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

function createFakeRexCluster({
  hosts = {},
  failAt = null,
  leakSessionAfterKill = false,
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

    if (spec.preExistingSession) {
      const s = spec.preExistingSession;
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
        block.records = [
          {
            state: "working",
            updated_at: "2026-12-08T10:00:00Z",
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
            updated_at: "2026-12-08T10:00:02Z",
            owner: { pid: 4242, name: "node" },
          },
        ];
      } else if (line.includes("BLOCKED")) {
        block.output += "STAGE_BLOCKED\n";
        block.records = [
          {
            state: "blocked",
            updated_at: "2026-12-08T10:00:03Z",
            owner: { pid: 4242, name: "node" },
          },
        ];
      } else if (line.includes("DONE")) {
        block.output += "STAGE_DONE\n";
        block.records = [
          {
            state: "done",
            updated_at: "2026-12-08T10:00:04Z",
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

  const runner = {
    async run(args) {
      commandsSeen.push(args);
      const { hostKey, rest } = extractServer(args);
      const srv = servers.get(hostKey);
      if (!srv || srv.spec.unreachable) {
        return {
          code: 1,
          stdout: "",
          stderr: `failed to connect to server ${hostKey}: connection refused`,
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
            instance_id: srv.spec.instanceId ?? `inst-${hostKey}`,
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
            block.output += "GOT_SIGINT\n";
            block.exitCode = 0;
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
          return {
            code: 0,
            stdout: JSON.stringify({
              instance_id: srv.spec.instanceId ?? `inst-${hostKey}`,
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

describe("privacy sanitizer", () => {
  test("scrubs hosts, homes, projects, accounts, tailnet DNS, emails, and parity repo while keeping public roles", () => {
    const sanitizer = createSanitizer({
      hostKeys: ["alpha-linux", "gamma-win"],
      rexHosts: ["alpha-linux", "gamma-win"],
      projects: ["/home/testuser/projects", "C:/Users/testuser/projects"],
      homes: ["/home/testuser", "C:/Users/testuser"],
      accounts: ["testuser", "testauthor"],
      parityRepo: "acme/scratch-repo",
    });

    const dirty = {
      role: "the Linux host",
      controller: "the controller",
      localWord: "local session stays intact",
      cmd: "rex -S alpha-linux exec in /home/testuser/projects/app",
      winPath: "C:\\Users\\testuser\\projects\\repo and C:\\Users\\testuser\\.config",
      homePath: "/home/testuser/.local/state/rex.log",
      gitUrl: "https://github.com/acme/scratch-repo.git for testauthor",
      network: "alpha-linux.tail999.ts.net owned by testuser@example.test",
      ghAuth: "Logged in to github.com account secretghuser (keyring)",
      nested: ["gamma-win", "logged in as testuser"],
    };

    const clean = sanitizer.sanitize(dirty);
    expect(clean.role).toBe("the Linux host");
    expect(clean.controller).toBe("the controller");
    expect(clean.localWord).toBe("local session stays intact");
    expect(clean.cmd).toBe("rex -S <host> exec in <projects>/app");
    expect(clean.winPath).toBe("<projects>\\repo and <home>\\.config");
    expect(clean.homePath).toBe("<home>/.local/state/rex.log");
    expect(clean.gitUrl).toBe("https://github.com/<scratch-repo>.git for <user>");
    expect(clean.network).toBe("<tailnet-host> owned by <email>");
    expect(clean.ghAuth).toBe("Logged in to github.com account <account> (keyring)");
    expect(clean.nested).toEqual(["<host>", "logged in as <user>"]);

    const serialized = JSON.stringify(clean);
    for (const secret of ["alpha-linux", "gamma-win", "testuser", "testauthor", "secretghuser", "acme/scratch-repo", "tail999.ts.net", "example.test"]) {
      expect(serialized).not.toContain(secret);
    }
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

  test("probes all 18 operations across controller, Linux, and Windows hosts with sanitized output and verified cleanup", async () => {
    const fake = createFakeRexCluster({
      hosts: {
        local: {
          rexVersion: "0.1.0-preview.25",
          apiRevision: 24,
          instanceId: "inst-ctrl",
          account: "localuser",
          homeDir: "/Users/localuser",
          callerLocation: { session_id: "sess-caller", window_id: "win-caller", block_id: "blk-caller" },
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
      timings: FAST_TIMINGS,
      now: () => "2026-12-08T12:00:00.000Z",
    });

    expect(report.operations).toEqual([...OPERATIONS]);
    expect(report.hosts.map((h) => h.role)).toEqual([
      "the controller",
      "the Linux host",
      "the Windows host",
    ]);

    for (const host of report.hosts) {
      expect(host.available).toBe(true);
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
    expect(linuxHost.toolingPath.nodeBin).toBe("<home>/.nvm/node");

    const winHost = report.hosts.find((h) => h.role === "the Windows host");
    expect(winHost.windowsGithub.ghAuth.ok).toBe(true);
    expect(winHost.windowsGithub.gitLsRemote.ok).toBe(true);
    expect(winHost.windowsGithub.ghAuth.detail).not.toContain("testuser");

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

  test("guarantees cleanup in finally when a mid-probe operation throws", async () => {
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
      timings: FAST_TIMINGS,
    });

    const ctrl = report.hosts[0];
    expect(ctrl.operations.focus.ok).toBe(false);
    expect(ctrl.operations.focus.status).toBe("fail");
    expect(ctrl.operations.focus.detail).toContain("injected failure");
    expect(ctrl.cleanup.verified).toBe(true);
    expect(fake.servers.get("local").sessions.size).toBe(0);
  });

  test("cleanup verification detects and reports leaked probe-53-* sessions", async () => {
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
      timings: FAST_TIMINGS,
    });

    const ctrl = report.hosts[0];
    expect(ctrl.cleanup.verified).toBe(false);
    expect(ctrl.cleanup.remainingSessions.some((s) => s.startsWith("probe-53-leak99-"))).toBe(true);
  });

  test("marks unreachable and unconfigured hosts as not_possible without crashing healthy hosts", async () => {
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
      timings: FAST_TIMINGS,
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
      expect(dead.operations[op].detail).toBe("host unreachable");
    }

    const noRex = report.hosts[2];
    expect(noRex.role).toBe("the macOS host");
    expect(noRex.available).toBe(false);
    expect(noRex.operations.available.status).toBe("not_possible");
    expect(noRex.operations.exec.status).toBe("not_possible");
    expect(noRex.operations.exec.detail).toBe("no rex host configured");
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
