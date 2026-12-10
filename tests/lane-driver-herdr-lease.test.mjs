import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readdir, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const driverUrl = new URL("../plugins/pstack/skills/lane/scripts/lib/drivers/herdr.mjs", import.meta.url).href;
const leaseMs = 600;

test.skipIf(process.platform === "win32").each(["idle", "running", "spill", "put"])(
  "herdr closes its %s helper after its owner is killed",
  async (scenario) => {
    const dir = await mkdtemp(join(tmpdir(), "lane-helper-lease-"));
    const source = join(dir, "source");
    const destination = join(dir, "destination");
    if (scenario === "put") {
      await writeFile(source, Buffer.alloc(9000, 97));
      await writeFile(destination, "original");
    }
    const owner = spawn("node", ["--input-type=module", "-e", `
      import { createDriver } from ${JSON.stringify(driverUrl)};
      import { setTimeout as delay } from "node:timers/promises";
      let seq = 0;
      const waiting = new Map();
      process.on("message", ({id, result}) => {
        waiting.get(id)?.(result);
        waiting.delete(id);
      });
      const driver = createDriver({ timings: { helperLeaseMs: ${leaseMs} }, transport: {
        run(args) {
          return new Promise(resolve => {
            const id = ++seq;
            waiting.set(id, resolve);
            process.send({id, args});
          });
        }
      }});
      if (${JSON.stringify(scenario)} === "put") {
        process.send({ready: true});
        await driver.put("host", ${JSON.stringify(source)}, ${JSON.stringify(destination)});
      } else {
        const cmd = (script) => driver.exec("host", [process.execPath, "-e", script]);
        await cmd("console.log('first')");
        await delay(${leaseMs * 2});
        const second = await cmd("setTimeout(() => console.log('second'), ${leaseMs * 2})");
        if (second.stdout !== "second\\n") throw Error("second exec failed: " + JSON.stringify(second));
        process.send({ready: true});
        if (${JSON.stringify(scenario)} === "running") await cmd("setTimeout(() => {}, 60000)");
        if (${JSON.stringify(scenario)} === "spill") await cmd("process.stdout.write('x'.repeat(45000))");
      }
    `], { stdio: ["ignore", "ignore", "inherit", "ipc"], serialization: "json" });
    let pane;
    let output = "";
    let paneEnv;
    let ready = false;
    let busy = false;
    let creates = 0;
    async function run(args) {
      const [object, verb, , payload] = args.slice(2);
      if (verb === "snapshot") return { snapshot: { workspaces: [{ workspace_id: "ws" }] } };
      if (verb === "create") {
        creates++;
        paneEnv = { ...process.env, TMPDIR: dir };
        for (let i = 0; i < args.length; i++) if (args[i] === "--env") {
          const value = args[++i];
          const sep = value.indexOf("=");
          paneEnv[value.slice(0, sep)] = value.slice(sep + 1);
        }
        return { tab: { tab_id: "tab" }, root_pane: { pane_id: "pane" } };
      }
      if (verb === "process-info") return { process_info: { foreground_processes: [{ pid: 1, name: "bash" }] } };
      if (object === "pane" && (verb === "run" || verb === "send-text")) {
        if (!pane) {
          // As in an interactive pane, a returning command leaves the shell alive.
          pane = spawn("/bin/sh", ["-c", payload + "; cat"], { env: paneEnv, stdio: ["pipe", "pipe", "ignore"] });
          pane.stdout.on("data", chunk => { output += chunk; });
        } else {
          if (ready && verb === "run") busy = true;
          pane.stdin.write(payload + (verb === "run" ? "\r" : ""));
        }
        return {};
      }
      if (verb === "wait-output") {
        const end = args[args.indexOf("--match") + 1];
        while (owner.connected && !output.includes(end)) await delay(10);
        if (ready && (scenario === "spill" || scenario === "put")) {
          while (owner.connected) await delay(10);
        }
        return { read: { text: output, truncated: false } };
      }
      throw Error("unexpected CLI operation " + args.join(" "));
    }
    owner.on("message", async ({ id, args, ready: didStart }) => {
      if (didStart) { ready = true; return; }
      const result = await run(args);
      if (owner.connected) owner.send({ id, result: { code: 0, stdout: JSON.stringify({ result }), stderr: "" } });
    });
    const waitUntil = async (check, ms) => {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline && !(await check())) await delay(10);
      return check();
    };
    try {
      expect(await waitUntil(() => ready, 5000)).toBe(true);
      if (scenario === "running") expect(await waitUntil(() => busy, 1000)).toBe(true);
      if (scenario === "spill") expect(await waitUntil(async () => (await readdir(dir)).some(f => f.endsWith(".b64")), 1000)).toBe(true);
      if (scenario === "put") {
        expect(await waitUntil(async () => (await readdir(dir)).some(f => f.startsWith(".lane-put-")), 2000)).toBe(true);
      }
      expect(creates).toBe(1);
      const dead = once(owner, "exit");
      owner.kill("SIGKILL");
      await dead;
      expect(await waitUntil(() => pane.exitCode !== null || pane.signalCode !== null, leaseMs * 3)).toBe(true);
      if (scenario === "put") {
        expect(await readFile(destination, "utf8")).toBe("original");
        expect((await readdir(dir)).sort()).toEqual(["destination", "source"]);
      } else {
        expect(await readdir(dir)).toEqual([]);
      }
    } finally {
      owner.kill("SIGKILL");
      pane?.stdin.destroy();
      pane?.kill("SIGKILL");
      await rm(dir, { recursive: true, force: true });
    }
  },
  10000,
);
