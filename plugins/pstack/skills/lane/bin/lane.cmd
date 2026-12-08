@echo off
rem pstack-lane-launcher
for %%I in (node.exe) do if "%%~$PATH:I"=="" (
  echo lane: node not found on PATH 1>&2
  exit /b 127
)
node -e "const s=require('node:fs').readFileSync(process.argv[1],'utf8');new Function('require',s.slice(s.indexOf('//'+'JS')))(require)" -- "%~f0" %*
exit /b %ERRORLEVEL%
//JS
// RESOLVER_START
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const SEMVER_RE = new RegExp(
  "^v?(\\d+)\\.(\\d+)\\.(\\d+)(?:-([0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*))?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?\x24"
);
const DIGITS_RE = new RegExp("^\\d+\x24");

const MANIFESTS = [
  ...["claude", "codex", "antigravity", "muse", "grok"].map((h) => "." + h + "-plugin/plugin.json"),
  ".github/plugin/plugin.json",
  "plugin.json",
  "package.json",
];

const ALLOWED_NAMES = new Set([
  "pstack",
  "pstack-multiharness",
  "pstack-claude",
]);

function parseSemver(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  const match = SEMVER_RE.exec(trimmed);
  if (!match) return null;
  return {
    raw: trimmed,
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    pre: match[4] ? match[4].split(".") : [],
  };
}

function compareSemver(a, b) {
  if (a && !b) return 1;
  if (!a && b) return -1;
  if (!a && !b) return 0;
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  const aPre = a.pre;
  const bPre = b.pre;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;
  const len = Math.min(aPre.length, bPre.length);
  for (let i = 0; i < len; i++) {
    if (aPre[i] === bPre[i]) continue;
    const aNum = DIGITS_RE.test(aPre[i]);
    const bNum = DIGITS_RE.test(bPre[i]);
    if (aNum && bNum) {
      const ai = BigInt(aPre[i]);
      const bi = BigInt(bPre[i]);
      return ai < bi ? -1 : ai > bi ? 1 : 0;
    }
    if (aNum) return -1;
    if (bNum) return 1;
    return aPre[i] < bPre[i] ? -1 : 1;
  }
  return aPre.length - bPre.length;
}

function isDir(target) {
  try {
    return fs.statSync(target).isDirectory();
  } catch (e) {
    return false;
  }
}

function isFile(target) {
  try {
    return fs.statSync(target).isFile();
  } catch (e) {
    return false;
  }
}

function listDirs(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    return [];
  }
  const names = [];
  for (const entry of entries) {
    if (entry.isDirectory() || (entry.isSymbolicLink() && isDir(path.join(dir, entry.name)))) {
      names.push(entry.name);
    }
  }
  names.sort();
  return names;
}

function absEnv(val, fallback) {
  return typeof val === "string" && val.length > 0 && path.isAbsolute(val) ? val : fallback;
}

function vibeRoot(val, home) {
  if (typeof val !== "string" || val.length === 0) return path.join(home, ".vibe");
  const tilde = val === "~" || val.startsWith("~/") || (process.platform === "win32" && val.startsWith("~\\"));
  const expanded = tilde ? path.join(home, val.slice(1)) : val;
  return path.isAbsolute(expanded) ? expanded : path.join(home, ".vibe");
}

function readPluginMeta(dir) {
  for (const rel of MANIFESTS) {
    const manifestPath = path.join(dir, rel);
    if (!isFile(manifestPath)) continue;
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    } catch (e) {
      continue;
    }
    if (!parsed || typeof parsed !== "object") continue;
    if (typeof parsed.name === "string" && !ALLOWED_NAMES.has(parsed.name)) {
      return { valid: false, version: null };
    }
    if (typeof parsed.version === "string") {
      const sv = parseSemver(parsed.version);
      if (sv) return { valid: true, version: sv };
    }
  }
  if (path.basename(dir) === "pstack" && path.basename(path.dirname(dir)) === "plugins") {
    const versionFile = path.join(dir, "..", "..", "VERSION");
    if (isFile(versionFile)) {
      try {
        const sv = parseSemver(fs.readFileSync(versionFile, "utf8"));
        if (sv) return { valid: true, version: sv };
      } catch (e) {}
    }
  }
  return { valid: true, version: null };
}

function expandPluginRoots(spec) {
  const root = spec.root;
  const kind = spec.kind;
  const out = [];
  if (kind === "direct") {
    out.push(root);
  } else if (kind === "marketplace-versioned" || kind === "marketplace-flat") {
    for (const m of listDirs(root)) {
      const base = path.join(root, m, "pstack");
      if (!isDir(base)) continue;
      out.push(base);
      for (const v of listDirs(base)) {
        out.push(path.join(base, v));
      }
    }
  } else if (kind === "omp-cache") {
    for (const d of listDirs(root)) {
      if (d.includes("___pstack___") || d === "pstack" || d.startsWith("pstack-") || d.startsWith("pstack_")) {
        out.push(path.join(root, d));
      }
    }
  } else if (kind === "muse-cache") {
    out.push(path.join(root, "pstack", "package"));
    for (const src of listDirs(root)) {
      const pstackDir = path.join(root, src, "pstack");
      for (const hash of listDirs(pstackDir)) {
        out.push(path.join(pstackDir, hash, "package"));
      }
    }
  } else if (kind === "prefixed") {
    for (const d of listDirs(root)) {
      if (d === "pstack" || d.startsWith("pstack-")) {
        out.push(path.join(root, d));
      }
    }
  } else if (kind === "pi-git") {
    for (const host of listDirs(root)) {
      const hostDir = path.join(root, host);
      for (const owner of listDirs(hostDir)) {
        const ownerDir = path.join(hostDir, owner);
        for (const repo of listDirs(ownerDir)) {
          out.push(path.join(ownerDir, repo, "plugins", "pstack"));
        }
      }
    }
  } else if (kind === "opencode-cache") {
    out.push(path.join(root, "node_modules", "pstack", "plugins", "pstack"));
    const npmDir = path.join(root, "npm");
    for (const pkg of listDirs(npmDir)) {
      if (!pkg.includes("pstack")) continue;
      const pkgDir = path.join(npmDir, pkg);
      for (const ver of listDirs(pkgDir)) {
        out.push(path.join(pkgDir, ver, "node_modules", "pstack", "plugins", "pstack"));
        out.push(path.join(pkgDir, ver, "node_modules", "pstack"));
      }
    }
  }
  return out;
}

function buildRootTable(env, home) {
  const xdgData = absEnv(env.XDG_DATA_HOME, path.join(home, ".local", "share"));
  const xdgCache = absEnv(env.XDG_CACHE_HOME, path.join(home, ".cache"));
  const kimiHome = absEnv(env.KIMI_CODE_HOME, path.join(home, ".kimi-code"));
  const roots = [
    { kind: "direct", root: path.join(xdgData, "open-pstack", "pstack") },
  ];
  const claudeCache = env.CLAUDE_CODE_PLUGIN_CACHE_DIR;
  if (typeof claudeCache === "string" && claudeCache.length > 0 && path.isAbsolute(claudeCache)) {
    roots.push({ kind: "marketplace-versioned", root: claudeCache });
    roots.push({ kind: "marketplace-versioned", root: path.join(claudeCache, "cache") });
  }
  roots.push(
    { kind: "marketplace-versioned", root: path.join(absEnv(env.CLAUDE_CONFIG_DIR, path.join(home, ".claude")), "plugins", "cache") },
    { kind: "marketplace-versioned", root: path.join(absEnv(env.CODEX_HOME, path.join(home, ".codex")), "plugins", "cache") },
    { kind: "marketplace-flat", root: path.join(absEnv(env.COPILOT_HOME, path.join(home, ".copilot")), "installed-plugins") },
    { kind: "direct", root: path.join(home, ".gemini", "config", "plugins", "pstack") },
    { kind: "omp-cache", root: path.join(home, ".omp", "plugins", "cache", "plugins") },
    { kind: "muse-cache", root: path.join(xdgData, "muse", "plugins", "cache") },
    { kind: "direct", root: path.join(absEnv(env.MINIMAX_DATA_DIR, path.join(home, ".minimax")), "plugins", "pstack") },
    { kind: "direct", root: path.join(vibeRoot(env.VIBE_HOME || "", home), "plugins", "pstack") },
    { kind: "prefixed", root: path.join(absEnv(env.GROK_HOME, path.join(home, ".grok")), "installed-plugins") },
    { kind: "direct", root: path.join(kimiHome, "plugins", "managed", "pstack", "plugins", "pstack") },
    { kind: "direct", root: path.join(kimiHome, "plugins", "pstack") },
    { kind: "pi-git", root: path.join(absEnv(env.PI_CODING_AGENT_DIR, path.join(home, ".pi", "agent")), "git") },
    { kind: "opencode-cache", root: path.join(xdgCache, "opencode") },
    { kind: "skill-dir", root: path.join(home, ".agents", "skills", "lane") },
    { kind: "skill-dir", root: path.join(absEnv(env.FREEHAND_HOME, path.join(home, ".freehand")), "skills", "lane") }
  );
  return roots;
}

function findNewestLane(env, home) {
  const effectiveEnv = env || process.env;
  const effectiveHome = home || os.homedir();
  const roots = buildRootTable(effectiveEnv, effectiveHome);
  let best = null;

  function consider(entry, version) {
    if (!best || compareSemver(version, best.version) > 0) {
      best = { entry, version };
    }
  }

  for (const spec of roots) {
    if (spec.kind === "skill-dir") {
      const entry = path.join(spec.root, "scripts", "lane.mjs");
      if (!isFile(entry)) continue;
      let version = null;
      let rejected = false;
      try {
        const real = fs.realpathSync(spec.root);
        if (path.basename(real) === "lane" && path.basename(path.dirname(real)) === "skills") {
          const pluginRoot = path.dirname(path.dirname(real));
          const meta = readPluginMeta(pluginRoot);
          if (!meta.valid) {
            if (fs.lstatSync(spec.root).isSymbolicLink()) rejected = true;
          } else {
            version = meta.version;
          }
        }
      } catch (e) {
        version = null;
      }
      if (!rejected) consider(entry, version);
      continue;
    }

    for (const dir of expandPluginRoots(spec)) {
      const entry = path.join(dir, "skills", "lane", "scripts", "lane.mjs");
      if (!isFile(entry)) continue;
      const meta = readPluginMeta(dir);
      if (!meta.valid) continue;
      consider(entry, meta.version);
    }
  }

  return best;
}
// RESOLVER_END
const found = findNewestLane();
if (!found) {
  process.stderr.write("Error: no pstack install with lane found\n");
  process.exit(1);
}
const res = require("node:child_process").spawnSync(process.execPath, [found.entry, ...process.argv.slice(2)], { stdio: "inherit" });
if (res.error) {
  process.stderr.write("lane: " + res.error.message + "\n");
  process.exit(1);
}
process.exit(res.status === null ? 1 : res.status);
