import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test.skipIf(process.platform === "win32")("a pending heartbeat allows natural exit and closes the helper tab", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lane-heartbeat-"));
  const cli = join(dir, "herdr");
  const driverUrl = new URL("../plugins/pstack/skills/lane/scripts/lib/drivers/herdr.mjs", import.meta.url).href;
  try {
    await writeFile(cli, `#!/usr/bin/env node
const { existsSync, writeFileSync } = require("node:fs");
const { setTimeout: delay } = require("node:timers/promises");
const [op, verb, id] = process.argv.slice(4);
async function run() {
  if (verb === "snapshot") return { snapshot: { workspaces: [{ workspace_id: "ws" }] } };
  if (verb === "create") return { tab: { tab_id: "tab" }, root_pane: { pane_id: "pane" } };
  if (verb === "process-info") return { process_info: { foreground_processes: [{ pid: 1, name: "bash" }] } };
  if (verb === "run") return {};
  if (verb === "send-text") {
    writeFileSync("pending", "");
    while (existsSync("pending")) await delay(20);
    return {};
  }
  if (verb === "wait-output") {
    while (!existsSync("pending")) await delay(20);
    const end = process.argv[process.argv.indexOf("--match") + 1];
    const data = Buffer.from(JSON.stringify({ code: 0, stdout: "done" })).toString("base64");
    return { read: { text: end.replace("_E_", "_S_") + data + end, truncated: false } };
  }
  if (op === "tab" && verb === "close") {
    writeFileSync("closed", id);
    return {};
  }
  throw Error("unexpected " + op + " " + verb);
}
run().then(result => console.log(JSON.stringify({ result })));
`, { mode: 0o755 });
    const owner = spawn("node", ["--input-type=module", "-e", `
      import { createDriver } from ${JSON.stringify(driverUrl)};
      const driver = createDriver({ herdrBin: ${JSON.stringify(cli)}, timings: { helperLeaseMs: 300 } });
      const result = await driver.exec("host", ["echo", "done"]);
      if (result.code !== 0 || result.stdout !== "done") throw Error(JSON.stringify(result));
    `], { cwd: dir, stdio: "ignore", timeout: 3000 });
    expect(await once(owner, "exit")).toEqual([0, null]);
    expect(await readFile(join(dir, "closed"), "utf8")).toBe("tab");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 6000);
