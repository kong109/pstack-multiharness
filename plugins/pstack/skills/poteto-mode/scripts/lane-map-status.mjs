import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

// Only an unchanged, generated map is disposable. Git may report the
// entire ignored directory as one entry, so check siblings separately.
export function laneMapStatus(cwd) {
  const dir = join(cwd, ".pstack");
  try {
    const stat = lstatSync(dir, { throwIfNoEntry: false });
    if (!stat) return "absent";
    if (!stat.isDirectory()) return "keep";
    const files = readdirSync(dir);
    if (!files.length) return "absent";
    if (files.length !== 1 || files[0] !== "models.md") return "keep";
    const sheet = join(dir, "models.md");
    if (!lstatSync(sheet).isFile()) return "keep";
    const gitDir = execFileSync("git", ["rev-parse", "--absolute-git-dir"], { cwd, encoding: "utf8" }).trim();
    const stamp = readFileSync(join(gitDir, "pstack-map.sha256"), "utf8");
    return createHash("sha256").update(readFileSync(sheet)).digest("hex") === stamp ? "inherited" : "keep";
  } catch {
    return "keep";
  }
}
