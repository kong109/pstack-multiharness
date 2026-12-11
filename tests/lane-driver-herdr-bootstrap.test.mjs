import { expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createDriver } from "../plugins/pstack/skills/lane/scripts/lib/drivers/herdr.mjs";

const runFile = promisify(execFile);
const node = Bun.which("node");
const shells = process.platform === "win32"
  ? { cmd: process.env.ComSpec ?? "cmd.exe", pwsh: "pwsh.exe" }
  : { bash: Bun.which("bash") };

for (const [shell, ready] of [["bash", true], ["pwsh", true], ["pwsh", false], ["cmd", true], ["cmd", false]]) {
  const bin = shells[shell];
  test.skipIf(!bin)(`herdr starts and retires a worker in ${shell} (${ready ? "shell ready" : "startup child"})`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "herdr-bootstrap-"));
    const env = { ...process.env };
    const proc = new EventEmitter();
    let output = "";
    const driver = createDriver({
      proc,
      timings: { readyTimeoutMs: 5, readyPollMs: 1, helperLeaseMs: 1500 },
      transport: {
        async run([, , , verb, ...args]) {
          let result = {};
          if (verb === "snapshot") result = { snapshot: { workspaces: [{ workspace_id: "ws" }] } };
          if (verb === "create") {
            for (let i = 0; i < args.length; i++) {
              if (args[i] !== "--env") continue;
              const value = args[++i];
              const sep = value.indexOf("=");
              env[value.slice(0, sep)] = value.slice(sep + 1);
            }
            result = { tab: { tab_id: "tab" }, root_pane: { pane_id: "pane" } };
          }
          if (verb === "process-info") {
            result = { process_info: { foreground_processes: [{ pid: 1, name: ready ? shell : "startup" }] } };
          }
          if (verb === "run") {
            let script = args[1] + "\necho shell-resumed";
            let flags;
            if (shell === "bash") {
              env.PATH = dir;
              env.NODE_BIN = node;
              script = 'node() { "$NODE_BIN" "$@"; }\n' + script;
              flags = ["--noprofile", "--norc", "-c", script];
            } else if (shell === "cmd") {
              const file = join(dir, "pane.cmd");
              await writeFile(file, "@echo off\r\n" + script.replaceAll("\n", "\r\n"));
              flags = ["/d", "/c", file];
            } else {
              flags = ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script];
            }
            const { stdout, stderr } = await runFile(bin, flags, { env, timeout: 10000 });
            expect(stderr).toBe("");
            expect(stdout).not.toContain("shell-resumed");
            output = stdout;
          }
          if (verb === "wait-output") result = { read: { text: output, truncated: false } };
          return { code: 0, stdout: JSON.stringify({ result }), stderr: "" };
        },
      },
    });
    try {
      const result = await driver.exec("host", [node, "-e", "process.stdout.write('ready')"]);
      expect(result).toEqual({ code: 0, stdout: "ready", stderr: "" });
    } finally {
      proc.emit("beforeExit");
      await rm(dir, { recursive: true, force: true });
    }
  }, 15000);
}
