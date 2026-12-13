#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { findSheet, harnesses, resolveRole } from "../../poteto-mode/scripts/resolve-models.mjs";
import { checkForeignRequest, fill } from "../../poteto-mode/scripts/foreign-launch.mjs";

const models = JSON.parse(readFileSync(new URL("../../../models.json", import.meta.url), "utf8"));

// Resolve on the controller before a fresh remote checkout loses the project sheet.
export function coordinatorCommand({ session, cwd, home, env, parentModel }) {
  if (!Object.hasOwn(harnesses, session)) throw new Error("Pass --session with the controller harness");
  const { path } = findSheet({ session, cwd, home, env });
  const source = path ? readFileSync(path, "utf8") : "";
  const fallback = models[session]?.strongest ?? models.tiers.strongest;
  const seats = resolveRole(source, "coordinators", fallback, { session });
  if (seats.length !== 1) throw new Error("Choose one model for coordinators");
  const { harness = session, model, effort } = seats[0];
  const selected = model ?? parentModel;
  if (!selected) throw new Error("An inherited coordinator needs --parent-model");
  checkForeignRequest("coordinators", { harness, model: selected, effort });
  const spec = harnesses[harness];
  const args = [spec.command, ...fill(spec.model, { model: selected })];
  if (effort) args.push(...fill(spec.effort, { effort }));
  return args.join(" ");
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const { values } = parseArgs({ options: {
    session: { type: "string" }, cwd: { type: "string" }, "parent-model": { type: "string" },
  } });
  console.log(coordinatorCommand({ ...values, parentModel: values["parent-model"] }));
}
