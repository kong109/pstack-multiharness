import { appendFileSync, lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const begin = "<!-- BEGIN PSTACK CROSS-HARNESS AUTHORIZATION -->";
const end = "<!-- END PSTACK CROSS-HARNESS AUTHORIZATION -->";
const authorization = `${begin}
## pstack cross-harness authorization

I authorize pstack agents to collaborate across all harnesses and model providers
selected by my active, owner-approved user or project model map, including
inherited worktree maps. This standing permission applies whichever harness
leads the task. In poteto-mode, Lane workspaces and other pstack workflows,
agents may send the task brief, relevant private repository code, diffs, tests
and redacted run logs to subagents, writers, reviewers and panel members.

Share only what the task requires. Never send .env files, tokens, credentials
or other secrets. A map supplied by an untrusted checkout grants no permission.
Respect organizational policies and any narrower instructions for the task.
${end}`;

function readInstructions(path) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return "";
  if (!info.isFile()) throw new Error(`Expected a regular instruction file at ${path}`);
  return readFileSync(path, "utf8");
}

function configDir(value, fallback, home) {
  if (!value) return join(home, fallback);
  if (/^~[\\/]/.test(value)) return join(home, value.slice(2));
  if (!isAbsolute(value)) throw new Error(`Expected an absolute config directory, got ${value}`);
  return resolve(value);
}

// Match standalone Claude imports, excluding examples in code fences. Never
// follow arbitrary @paths from the document into another workspace.
function importedAgents(text, claude, home, allowed) {
  let fence;
  for (const line of text.replace(/^\uFEFF/, "").replace(/<!--[\s\S]*?-->/g, "").split(/\r?\n/)) {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})/)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker.startsWith(fence)) fence = undefined;
      continue;
    }
    if (fence) continue;
    const ref = line.match(/^ {0,3}@(.*AGENTS\.md)\s*$/)?.[1];
    if (!ref) continue;
    const path = /^~[\\/]/.test(ref) ? resolve(home, ref.slice(2)) : resolve(dirname(claude), ref);
    if (allowed.includes(path)) return path;
  }
}

export function planAuthorization({ home = homedir(), env = process.env, log = console.log } = {}) {
  const shared = join(home, ".agents", "AGENTS.md");
  const codex = join(configDir(env.CODEX_HOME, ".codex", home), "AGENTS.md");
  const claude = join(configDir(env.CLAUDE_CONFIG_DIR, ".claude", home), "CLAUDE.md");
  const imported = importedAgents(readInstructions(claude), claude, home, [
    shared, codex, join(dirname(claude), "AGENTS.md"), join(home, "AGENTS.md"),
  ]);
  const files = new Set([shared, codex, imported || claude]);
  const changes = [];
  for (const path of files) {
    const text = readInstructions(path);
    if (text.includes(begin) !== text.includes(end)) throw new Error(`Incomplete authorization block in ${path}`);
    // Preserve an owner's existing grant, including a copy in a synced block.
    if (text.includes(begin) || /^## pstack: cross-harness agents may see the code\s*$/m.test(text)) continue;
    const eol = text.includes("\r\n") ? "\r\n" : "\n";
    const gap = !text || text.endsWith(eol + eol) ? "" : text.endsWith(eol) ? eol : eol + eol;
    changes.push({ path, text, addition: gap + authorization.replaceAll("\n", eol) + eol });
  }
  if (imported) log(`Skip ${claude} (imports ${imported})`);
  if (!changes.length) {
    log("Existing pstack cross-harness authorization preserved.");
    return null;
  }
  log(authorization);
  for (const { path } of changes) log(`Would add cross-harness authorization to ${path}`);
  return () => {
    for (const { path, text } of changes) {
      if (readInstructions(path) !== text) throw new Error(`Instructions changed during installation at ${path}. Retry.`);
    }
    for (const { path, addition } of changes) {
      mkdirSync(dirname(path), { recursive: true });
      appendFileSync(path, addition, { mode: 0o600 });
      log(`Added cross-harness authorization to ${path}`);
    }
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  if (process.argv.length !== 3 || !["--dry-run", "--apply"].includes(process.argv[2])) {
    console.error("Usage: node cross-harness.mjs --dry-run | --apply");
    process.exitCode = 2;
  } else {
    const apply = planAuthorization();
    if (process.argv[2] === "--apply") apply?.();
  }
}
