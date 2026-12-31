import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

// Git may collapse the ignored directory to one entry. Inspect every sibling
// without following links. A writer still owns any nonempty drop-box.
export function laneMapStatus(cwd) {
  const dir = join(cwd, ".pstack");
  try {
    const stat = lstatSync(dir, { throwIfNoEntry: false });
    if (!stat) return "absent";
    if (!stat.isDirectory()) return "keep";
    const files = readdirSync(dir);
    if (!files.length) return "absent";
    for (const name of files) {
      const path = join(dir, name);
      const stat = lstatSync(path);
      if (name === "leaves") {
        if (!stat.isDirectory() || readdirSync(path).length) return "keep";
      } else if (!["models.md", "run.json"].includes(name) || !stat.isFile()) {
        return "keep";
      }
    }
    if (!files.includes("models.md")) return "inherited";
    const sheet = join(dir, "models.md");
    const gitDir = execFileSync("git", ["rev-parse", "--absolute-git-dir"], {
      cwd,
      encoding: "utf8",
    }).trim();
    const stamp = readFileSync(join(gitDir, "pstack-map.sha256"), "utf8");
    return createHash("sha256").update(readFileSync(sheet)).digest("hex") ===
      stamp
      ? "inherited"
      : "keep";
  } catch {
    return "keep";
  }
}
