// The owner can die before herdr returns the ID of its new tab. Keep the
// create response and the owner's IPC channel in a separate process until
// the remote worker has answered its first request.
import { spawnSync } from "node:child_process";

process.once("message", ({ bin, prefix, args, timeout }) => {
  const run = (command) => spawnSync(bin, [...prefix, ...command], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout,
    killSignal: "SIGKILL",
  });
  const res = run(args);
  const kind = args[0];
  let id;
  try {
    id = JSON.parse(res.stdout).result[kind][kind + "_id"];
  } catch {}

  const close = () => {
    if (typeof id !== "string" || !id) return;
    const args = [kind, "close", id];
    if (run(args).status !== 0) setTimeout(() => run(args), 250);
  };
  process.once("disconnect", close);
  process.once("message", (ack) => {
    if (ack === "release") {
      process.off("disconnect", close);
      if (process.connected) process.disconnect();
    }
  });
  process.send({
    code: res.status ?? 1,
    stdout: res.stdout ?? "",
    stderr: res.stderr || res.error?.message || "",
    timedOut: res.error?.code === "ETIMEDOUT",
    spawnError: res.error?.message,
  }, () => {
    if (!id && process.connected) process.disconnect();
  });
});
