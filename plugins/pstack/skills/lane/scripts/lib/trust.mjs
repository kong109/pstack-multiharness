import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { KNOWN_AGENT_KINDS } from "./agents.mjs";

/**
 * @typedef {import("./types.mjs").Io} Io
 */

/**
 * @typedef {object} TrustStore
 * @property {"claude" | "codex" | "grok" | "muse" | "agy"} kind
 * @property {"repo" | "worktree"} key
 * @property {string | null} dirEnv
 * @property {readonly string[]} homeDir
 * @property {readonly string[]} file
 */

/** @type {readonly Readonly<TrustStore>[]} */
export const STORES = Object.freeze([
  Object.freeze({
    kind: "claude",
    key: "repo",
    dirEnv: "CLAUDE_CONFIG_DIR",
    homeDir: Object.freeze([]),
    file: Object.freeze([".claude.json"]),
  }),
  Object.freeze({
    kind: "codex",
    key: "repo",
    dirEnv: "CODEX_HOME",
    homeDir: Object.freeze([".codex"]),
    file: Object.freeze(["config.toml"]),
  }),
  Object.freeze({
    kind: "grok",
    key: "repo",
    dirEnv: "GROK_HOME",
    homeDir: Object.freeze([".grok"]),
    file: Object.freeze(["trusted_folders.toml"]),
  }),
  Object.freeze({
    kind: "muse",
    key: "worktree",
    dirEnv: "XDG_CONFIG_HOME",
    homeDir: Object.freeze([".config"]),
    file: Object.freeze(["muse", "trust.json"]),
  }),
  Object.freeze({
    kind: "agy",
    key: "worktree",
    dirEnv: null,
    homeDir: Object.freeze([".gemini", "antigravity-cli"]),
    file: Object.freeze(["settings.json"]),
  }),
]);

/** @type {Readonly<Record<string, Readonly<TrustStore>>>} */
const STORE_BY_KIND = Object.freeze(
  Object.fromEntries(STORES.map((store) => [store.kind, store])),
);

const KNOWN_KIND_SET = new Set(KNOWN_AGENT_KINDS);

const HOMEDIR_SCRIPT = "process.stdout.write(require('node:os').homedir())";

const CANONICALIZE_SCRIPT =
  'const fs=require("node:fs");process.stdout.write(JSON.stringify(process.argv.slice(1).map((d)=>{try{return fs.realpathSync(d)}catch{return null}})))';

const PREAPPROVE_PROBE_SCRIPT = [
  "(()=>{",
  'const fs=require("node:fs"),os=require("node:os"),path=require("node:path");',
  "const cfg=JSON.parse(process.argv[1]);",
  "const rawDirs=process.argv.slice(2);",
  "const home=cfg.home||os.homedir();",
  'if(!home){process.stdout.write(JSON.stringify({error:"cannot determine home directory"}));return;}',
  "let storePath=cfg.storePath;",
  "if(!storePath){",
  "  if(cfg.override){",
  '    let exp=cfg.override;',
  '    if(exp==="~"){exp=home;}else if(exp.startsWith("~/")||(process.platform==="win32"&&exp.startsWith("~\\\\"))){exp=path.join(home,exp.slice(2));}',
  "    if(!path.isAbsolute(exp)){exp=path.resolve(cfg.workingDir,exp);}",
  "    storePath=path.join(exp,...cfg.file);",
  "  }else{",
  "    storePath=path.join(home,...cfg.homeDir,...cfg.file);",
  "  }",
  "}",
  "const canonical=rawDirs.map((d)=>{try{return fs.realpathSync(d);}catch{return null;}});",
  "let existing=null,readError=null;",
  'try{existing=fs.readFileSync(storePath,"utf8");}catch(e){if(!e||e.code!=="ENOENT"){readError=String(e&&e.message||e);}}',
  "process.stdout.write(JSON.stringify({home,storePath,canonical,existing,readError}));",
  "})();",
].join("");

const INSPECT_PATH_SCRIPT = `
const fs = require("node:fs");
const p = process.argv[1];
const path = require("node:path");
try {
  const lst = fs.lstatSync(p, { throwIfNoEntry: false });
  let target = p;
  if (lst?.isSymbolicLink()) {
    try { target = fs.realpathSync(p); }
    catch (err) { if (err.code === "ENOENT") throw new Error("broken symlink"); throw err; }
  }
  if (lst && !(lst.isSymbolicLink() ? fs.statSync(target) : lst).isFile()) {
    throw new Error("trust store path is a directory or special file");
  }
  if (lst && process.argv[2] === "check-utf8" && !require("node:buffer").isUtf8(fs.readFileSync(target))) {
    throw new Error("invalid UTF-8");
  }
  const scratch = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "lane-trust-"));
  console.log(JSON.stringify({ target, stage: path.join(scratch, "upload") }));
} catch (err) {
  console.log(JSON.stringify({ error: err.message }));
}
`;

const DISCARD_STAGE_SCRIPT = `
const fs = require("node:fs");
const stage = process.argv[1];
fs.rmSync(stage, { force: true });
try { fs.rmdirSync(require("node:path").dirname(stage)); }
catch (err) { if (err.code !== "ENOENT") throw err; }
`;

const POSIX_PUBLISH = String.raw`
use strict;
use warnings;
use Fcntl qw(:DEFAULT :flock);
use File::Basename qw(dirname);
use Cwd qw(realpath);
use Digest::SHA;
use Errno qw(ENOENT);
my ($store, $target, $expected, $size, $tmp) = @ARGV;
binmode(STDIN);
my $content = do { local $/; <STDIN> };
length($content) == $size or die "incomplete trust store upload\n";
my $dir = dirname($target);
sysopen(my $lock, $dir, O_RDONLY) or die "$dir: $!\n";
$SIG{ALRM} = sub { die "$dir is locked by another writer\n" };
alarm 10;
flock($lock, LOCK_EX) or die "flock $dir: $!\n";
alarm 0;
my $resolved = -l $store ? realpath($store) : $store;
if (!defined($resolved) || $resolved ne $target) { print "retry"; exit }
my $actual = "missing";
my $mode = 0600;
if (sysopen(my $in, $target, O_RDONLY)) {
  binmode($in);
  $actual = Digest::SHA->new(256)->addfile($in)->hexdigest;
  $mode = (stat($in))[2] & 0777;
  close($in) or die "$target: $!\n";
} elsif ($! != ENOENT) { die "$target: $!\n" }
if ($actual ne $expected) { print "retry"; exit }
$SIG{HUP} = $SIG{QUIT} = $SIG{INT} = $SIG{TERM} = 'IGNORE';
unlink($tmp) or $! == ENOENT or die "$tmp: $!\n";
sysopen(my $out, $tmp, O_WRONLY | O_CREAT | O_EXCL, 0600) or die "$tmp: $!\n";
eval {
  binmode($out);
  print {$out} $content or die "$tmp: $!\n";
  chmod($mode, $tmp) or die "$tmp: $!\n";
  close($out) or die "$tmp: $!\n";
  rename($tmp, $target) or die "$target: $!\n";
};
if ($@) { unlink($tmp); die $@ }
print "published";
`;

const WINDOWS_PUBLISH = String.raw`
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'
trap { [Console]::Error.WriteLine($_.Exception.GetBaseException().Message); exit 1 }
$data = $env:LANE_TRUST_PUBLISH | ConvertFrom-Json
$store, $target, $expected, $tmp = $data.store, $data.target, $data.expected, $data.tmp
$content = [IO.MemoryStream]::new()
[Console]::OpenStandardInput().CopyTo($content)
if ($content.Length -ne $data.size) { throw "incomplete trust store upload" }
$dir = [IO.Path]::GetDirectoryName($target)
$gate = [IO.Path]::Combine($dir, '.lane-trust.guard')
$timer = [Diagnostics.Stopwatch]::StartNew()
while ($true) {
  try {
    $lock = [IO.FileStream]::new($gate, [IO.FileMode]::CreateNew, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None, 4096, [IO.FileOptions]::DeleteOnClose)
    break
  } catch {
    $code = $_.Exception.GetBaseException().HResult -band 65535
    if ($code -notin 32,80,183 -and !($code -eq 5 -and [IO.File]::Exists($gate))) { throw }
    if ($timer.ElapsedMilliseconds -ge 10000) { throw "$dir is locked by another writer" }
    Start-Sleep -Milliseconds 50
  }
}
try {
  $item = Get-Item -LiteralPath $store -Force -ErrorAction SilentlyContinue
  if ($item.LinkType -eq 'SymbolicLink') {
    & $data.runtime -e "const d=JSON.parse(process.env.LANE_TRUST_PUBLISH);process.exit(require('fs').realpathSync(d.store).toLowerCase()===d.target.toLowerCase()?0:1)"
    if ($LASTEXITCODE -ne 0) { [Console]::Write('retry'); exit }
  } elseif ($store -ne $target) { [Console]::Write('retry'); exit }
  $actual = 'missing'
  if ([IO.File]::Exists($target)) {
    $actual = (Get-FileHash -LiteralPath $target -Algorithm SHA256).Hash
  }
  if ($actual -ne $expected) { [Console]::Write('retry'); exit }
  try {
    [IO.File]::Delete($tmp)
    $out = [IO.File]::Open($tmp, 'CreateNew', 'Write', 'None')
    try { $content.WriteTo($out) } finally { $out.Dispose() }
    if ($actual -eq 'missing') { [IO.File]::Move($tmp, $target) }
    else { [IO.File]::Replace($tmp, $target, [NullString]::Value) }
    [Console]::Write('published')
  } finally { [IO.File]::Delete($tmp) }
} finally { $lock.Dispose() }
`;

const PUBLISH_SCRIPT = `
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { createDecipheriv, createHash } = require("node:crypto");
const [store, target, stage, expected, key, iv, tag] = process.argv.slice(1);
try {
  const cipher = fs.readFileSync(stage);
  fs.unlinkSync(stage);
  fs.rmdirSync(path.dirname(stage));
  const decrypt = createDecipheriv("aes-256-gcm", Buffer.from(key, "hex"), Buffer.from(iv, "hex"));
  decrypt.setAuthTag(Buffer.from(tag, "hex"));
  const input = Buffer.concat([decrypt.update(cipher), decrypt.final()]);
  const dir = path.dirname(target);
  if (expected === "missing") fs.mkdirSync(dir, { recursive: true });
  const targetId = createHash("sha256").update(target).digest("hex");
  const tmp = path.join(dir, ".lane-trust.publish-" + targetId);
  let cmd, args, env;
  if (process.platform === "win32") {
    const data = { store, target, expected, tmp, size: input.length, runtime: process.execPath };
    env = { ...process.env, LANE_TRUST_PUBLISH: JSON.stringify(data) };
    cmd = "powershell.exe";
    args = ["-NoProfile", "-NonInteractive", "-OutputFormat", "Text", "-EncodedCommand", Buffer.from(${JSON.stringify(WINDOWS_PUBLISH)}, "utf16le").toString("base64")];
  } else {
    cmd = fs.existsSync("/usr/bin/perl") ? "/usr/bin/perl" : "perl";
    args = ["-e", ${JSON.stringify(POSIX_PUBLISH)}, "--", store, target, expected, String(input.length), tmp];
  }
  const result = spawnSync(cmd, args, { input, env, encoding: "utf8", windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(result.stderr.trim() || "publisher interrupted");
  console.log(JSON.stringify({ status: result.stdout }));
} catch (err) {
  console.log(JSON.stringify({ error: err.message }));
}
`;

/** @type {WeakMap<Io, string>} */
const hostRuntimes = new WeakMap();

/**
 * @param {Io} io
 * @param {string} script
 * @param {string[]} [args]
 * @returns {Promise<{ code: number, stdout: string, stderr: string }>}
 */
async function execJs(io, script, args = []) {
  const tail = args.length > 0 ? ["-e", script, "--", ...args] : ["-e", script];
  const cached = hostRuntimes.get(io);
  let binary = cached ?? "node";
  if (binary !== "node" || script === PUBLISH_SCRIPT) return io.exec([binary, ...tail], {});
  let res;
  try {
    res = await io.exec([binary, ...tail], {});
  } catch (err) {
    if (!["ENOENT", "ENOEXEC", "EACCES"].includes(err.code) &&
        !/ENOENT|ENOEXEC|EACCES|executable not found/i.test(err.message)) throw err;
  }
  if (!res || res.code === 127 || (!cached && res.code !== 0)) {
    binary = process.execPath;
    res = await io.exec([binary, ...tail], {});
  }
  if (res.code === 0) hostRuntimes.set(io, binary);
  return res;
}

/**
 * @param {Io} io
 */
function pathLibFor(io) {
  return io?.os === "windows" ? path.win32 : path.posix;
}

/**
 * @param {unknown} val
 * @returns {val is Record<string, unknown>}
 */
function isPlainObject(val) {
  return val !== null && typeof val === "object" && !Array.isArray(val);
}

/**
 * @param {Io} io
 * @param {Record<string, string | undefined> | null | undefined} env
 * @returns {Promise<string>}
 */
async function resolveHome(io, env) {
  const e = env ?? {};
  if (io?.os === "windows") {
    const winHome =
      (typeof e.USERPROFILE === "string" && e.USERPROFILE) ||
      (typeof e.HOME === "string" && e.HOME) ||
      (typeof e.HOMEDRIVE === "string" &&
      e.HOMEDRIVE &&
      typeof e.HOMEPATH === "string" &&
      e.HOMEPATH
        ? e.HOMEDRIVE + e.HOMEPATH
        : "");
    if (winHome) return winHome;
  } else {
    if (typeof e.HOME === "string" && e.HOME.length > 0) {
      return e.HOME;
    }
  }

  const res = await execJs(io, HOMEDIR_SCRIPT);
  if (res.code === 0) {
    const home = res.stdout.replace(/[\r\n]+$/, "");
    if (home.length > 0) return home;
  }
  throw new Error("cannot determine home directory");
}

/**
 * @param {Readonly<TrustStore>} store
 * @param {{
 *   io: Io,
 *   home: string,
 *   env: Record<string, string | undefined> | null | undefined,
 *   workingDir: string | null | undefined,
 * }} opts
 * @returns {string}
 */
function resolveStorePath(store, { io, home, env, workingDir }) {
  const p = pathLibFor(io);
  const rawOverride =
    store.dirEnv && env && typeof env[store.dirEnv] === "string" ? env[store.dirEnv] : "";

  const trimmed = rawOverride.trim().replace(/^['"]+|['"]+$/g, "").trim();

  if (trimmed.length > 0) {
    if (trimmed.includes("$") || trimmed.includes("`")) {
      throw new Error(
        `cannot expand ${store.dirEnv}="${rawOverride}": contains unexpanded shell syntax`,
      );
    }

    let expanded = trimmed;
    if (expanded === "~") {
      expanded = home;
    } else if (expanded.startsWith("~/") || (io?.os === "windows" && expanded.startsWith("~\\"))) {
      expanded = p.join(home, expanded.slice(2));
    } else if (expanded.startsWith("~")) {
      throw new Error(
        `cannot expand ${store.dirEnv}="${rawOverride}": unsupported tilde prefix`,
      );
    }

    if (!p.isAbsolute(expanded)) {
      if (typeof workingDir === "string" && workingDir.length > 0) {
        expanded = p.resolve(workingDir, expanded);
      } else {
        throw new Error(
          `cannot resolve relative ${store.dirEnv}="${rawOverride}" without workingDir`,
        );
      }
    }

    return p.join(expanded, ...store.file);
  }

  return p.join(home, ...store.homeDir, ...store.file);
}

/**
 * @param {Io} io
 * @param {Array<string | null | undefined>} rawDirs
 * @returns {Promise<string[]>}
 */
async function expandCanonicalDirs(io, rawDirs) {
  /** @type {string[]} */
  const uniqueRaw = [];
  for (const dir of rawDirs) {
    if (typeof dir === "string" && dir.length > 0 && !uniqueRaw.includes(dir)) {
      uniqueRaw.push(dir);
    }
  }
  if (uniqueRaw.length === 0) return [];

  /** @type {Array<string | null>} */
  let resolved = [];
  try {
    const res = await execJs(io, CANONICALIZE_SCRIPT, uniqueRaw);
    if (res.code === 0 && res.stdout.trim().length > 0) {
      const parsed = JSON.parse(res.stdout);
      if (Array.isArray(parsed) && parsed.length === uniqueRaw.length) {
        resolved = parsed;
      }
    }
  } catch {
  }

  /** @type {string[]} */
  const out = [];
  for (let i = 0; i < uniqueRaw.length; i++) {
    const raw = uniqueRaw[i];
    if (!out.includes(raw)) out.push(raw);
    const canon = resolved[i];
    if (typeof canon === "string" && canon.length > 0 && !out.includes(canon)) {
      out.push(canon);
    }
  }
  return out;
}

/** @type {Map<string, Promise<void>>} */
const inProcessEdits = new Map();

/**
 * @param {Io} io
 * @param {string} dest
 * @param {string | Buffer} content
 */
async function upload(io, dest, content) {
  const tmp = path.join(tmpdir(), `lane-trust-local-${randomBytes(16).toString("hex")}`);
  try {
    await writeFile(tmp, content, { mode: 0o600, flag: "wx" });
    await io.put(tmp, dest);
  } finally {
    await unlink(tmp).catch(() => {});
  }
}

/**
 * @param {Io} io
 * @param {string} store
 * @param {(existing: string | null) => { changed: boolean, content: string } | null} edit
 * @param {{ content: string | null } | undefined} [initialRead]
 */
async function publishEdit(io, store, edit, initialRead = undefined) {
  const deadline = performance.now() + 10000;
  let prefetched = initialRead;
  for (;;) {
    let existing;
    if (prefetched !== undefined) {
      existing = prefetched.content;
      prefetched = undefined;
    } else {
      existing = await io.read(store);
    }
    const result = edit(existing);
    if (!result?.changed) return;
    const inspectArgs = existing?.includes("\uFFFD") ? [store, "check-utf8"] : [store];
    const inspection = await execJs(io, INSPECT_PATH_SCRIPT, inspectArgs).catch(() => null);
    if (!inspection || inspection.code !== 0) {
      if (!hostRuntimes.has(io)) {
        await execJs(io, 'process.stdout.write("ready")').catch(() => {});
      }
      if (hostRuntimes.has(io)) throw new Error(`cannot inspect "${store}"`);
      await upload(io, store, result.content);
      return;
    }
    const { target, stage, error } = JSON.parse(inspection.stdout);
    if (error) throw new Error(`cannot inspect "${store}": ${error}`);
    if (typeof target !== "string" || typeof stage !== "string") {
      throw new Error(`invalid inspection result for "${store}"`);
    }
    const expected = existing === null ? "missing" : createHash("sha256").update(existing).digest("hex");
    const key = randomBytes(32);
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    const bytes = Buffer.concat([cipher.update(result.content, "utf8"), cipher.final()]);
    try {
      await upload(io, stage, bytes);
      const published = await execJs(io, PUBLISH_SCRIPT, [
        store, target, stage, expected, key.toString("hex"), iv.toString("hex"),
        cipher.getAuthTag().toString("hex"),
      ]);
      if (published.code !== 0) throw new Error(published.stderr.trim() || "publisher interrupted");
      const reply = JSON.parse(published.stdout);
      if (reply.status === "published") return;
      if (reply.status !== "retry") throw new Error(reply.error || "invalid publisher response");
    } catch (err) {
      await execJs(io, DISCARD_STAGE_SCRIPT, [stage]).catch(() => {});
      throw new Error(`cannot publish "${store}": ${err.message || err}`);
    }
    if (performance.now() >= deadline) throw new Error(`"${store}" is locked by another writer`);
  }
}

/**
 * @param {Io} io
 * @param {string} store
 * @param {(existing: string | null) => { changed: boolean, content: string } | null} edit
 * @param {{ content: string | null } | undefined} [initialRead]
 */
async function updateStore(io, store, edit, initialRead = undefined) {
  const hasQueued = inProcessEdits.has(store);
  const prev = inProcessEdits.get(store) ?? Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(() => publishEdit(io, store, edit, hasQueued ? undefined : initialRead));
  inProcessEdits.set(store, next);
  try {
    await next;
  } finally {
    if (inProcessEdits.get(store) === next) inProcessEdits.delete(store);
  }
}

/**
 * @param {string} p
 * @param {boolean} isWin
 * @returns {string}
 */
function stripTrailingSeps(p, isWin) {
  if (!p) return p;
  let s = isWin ? p.replaceAll("/", "\\") : p;
  const sep = isWin ? "\\" : "/";
  while (s.length > 1 && s.endsWith(sep)) {
    if (isWin && s.length === 3 && s[1] === ":") break;
    s = s.slice(0, -1);
  }
  return s;
}

/**
 * @param {string} candidate
 * @param {string} target
 * @param {boolean} isWin
 * @returns {boolean}
 */
function isSameOrInside(candidate, target, isWin) {
  let c = stripTrailingSeps(candidate, isWin);
  let t = stripTrailingSeps(target, isWin);
  if (!c || !t) return false;
  if (isWin) {
    c = c.toLowerCase();
    t = t.toLowerCase();
  }
  const sep = isWin ? "\\" : "/";
  if (c === t) return true;
  if (t === sep || (isWin && t.length === 3 && t[1] === ":" && t[2] === "\\")) {
    return c.startsWith(t);
  }
  return c.startsWith(t + sep);
}

/**
 * @param {string} candidate
 * @param {string[]} targets
 * @param {boolean} isWin
 * @returns {boolean}
 */
function matchesAnyTarget(candidate, targets, isWin) {
  return targets.some((t) => isSameOrInside(candidate, t, isWin));
}

/**
 * @param {string} text
 * @param {string[]} targets
 * @param {boolean} isWin
 * @returns {boolean}
 */
function textMentionsAnyTarget(text, targets, isWin) {
  if (isWin) {
    const normalizedHaystack = text.toLowerCase().replace(/\\+/g, "/").replace(/\/+/g, "/");
    for (const target of targets) {
      const stripped = stripTrailingSeps(target, true);
      if (!stripped) continue;
      const needle = stripped.replace(/[\\/]+/g, "/").toLowerCase();
      if (normalizedHaystack.includes(needle)) return true;
    }
    return false;
  }
  for (const target of targets) {
    const stripped = stripTrailingSeps(target, false);
    if (!stripped) continue;
    if (text.includes(stripped)) return true;
    const jsonEscaped = JSON.stringify(stripped).slice(1, -1);
    if (jsonEscaped !== stripped && text.includes(jsonEscaped)) return true;
  }
  return false;
}

/**
 * @param {string | null} existing
 * @param {Record<string, unknown>} seed
 * @param {string} label
 * @returns {Record<string, unknown>}
 */
function parseJsonStoreObject(existing, seed, label) {
  if (existing === null) {
    return structuredClone(seed);
  }
  if (existing.trim().length === 0) {
    throw new Error(`${label}: existing file is empty; refusing to overwrite`);
  }
  let parsed;
  try {
    parsed = JSON.parse(existing);
  } catch (err) {
    throw new Error(
      `${label}: invalid JSON (${err instanceof Error ? err.message : String(err)})`,
    );
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`${label}: expected a top-level JSON object`);
  }
  return parsed;
}

/**
 * @param {string | null} existing
 * @param {string[]} dirs
 * @returns {{ changed: boolean, content: string }}
 */
function editClaudeJson(existing, dirs) {
  const root = parseJsonStoreObject(existing, {}, "claude trust store");
  if (root.projects !== undefined && !isPlainObject(root.projects)) {
    throw new Error('claude trust store: expected "projects" to be an object');
  }
  /** @type {Record<string, unknown>} */
  const projects = isPlainObject(root.projects) ? root.projects : {};
  let changed = false;

  for (const dir of dirs) {
    if (Object.hasOwn(projects, dir)) {
      const entry = projects[dir];
      if (!isPlainObject(entry)) {
        throw new Error(`claude trust store: expected projects[${JSON.stringify(dir)}] to be an object`);
      }
      if (entry.hasTrustDialogAccepted !== true) {
        entry.hasTrustDialogAccepted = true;
        changed = true;
      }
    } else {
      projects[dir] = { hasTrustDialogAccepted: true };
      changed = true;
    }
  }

  if (!changed) {
    return { changed: false, content: existing ?? "" };
  }
  root.projects = projects;
  return { changed: true, content: `${JSON.stringify(root, null, 2)}\n` };
}

/**
 * @param {string | null} existing
 * @param {string[]} dirs
 * @returns {{ changed: boolean, content: string }}
 */
function editMuseJson(existing, dirs) {
  const root = parseJsonStoreObject(existing, { schema_version: 1 }, "muse trust store");
  if (root.projects !== undefined && !isPlainObject(root.projects)) {
    throw new Error('muse trust store: expected "projects" to be an object');
  }
  /** @type {Record<string, unknown>} */
  const projects = isPlainObject(root.projects) ? root.projects : {};
  let changed = false;

  for (const dir of dirs) {
    if (Object.hasOwn(projects, dir)) {
      const entry = projects[dir];
      if (!isPlainObject(entry)) {
        throw new Error(`muse trust store: expected projects[${JSON.stringify(dir)}] to be an object`);
      }
      if (entry.decision === undefined) {
        entry.decision = "trusted";
        changed = true;
      }
    } else {
      projects[dir] = { decision: "trusted" };
      changed = true;
    }
  }

  if (!changed) {
    return { changed: false, content: existing ?? "" };
  }
  root.projects = projects;
  return { changed: true, content: `${JSON.stringify(root, null, 2)}\n` };
}

/**
 * @param {string | null} existing
 * @param {string[]} dirs
 * @returns {{ changed: boolean, content: string }}
 */
function editAgyJson(existing, dirs) {
  const root = parseJsonStoreObject(existing, {}, "agy trust store");
  if (root.trustedWorkspaces !== undefined && !Array.isArray(root.trustedWorkspaces)) {
    throw new Error('agy trust store: expected "trustedWorkspaces" to be an array');
  }
  /** @type {unknown[]} */
  const list = Array.isArray(root.trustedWorkspaces) ? [...root.trustedWorkspaces] : [];
  let changed = false;

  for (const dir of dirs) {
    if (!list.includes(dir)) {
      list.push(dir);
      changed = true;
    }
  }

  if (!changed) {
    return { changed: false, content: existing ?? "" };
  }
  root.trustedWorkspaces = list;
  return { changed: true, content: `${JSON.stringify(root, null, 2)}\n` };
}

/**
 * @param {string} existing
 * @param {string[]} targets
 * @param {boolean} isWin
 * @returns {{ changed: boolean, content: string }}
 */
function forgetMuseJson(existing, targets, isWin) {
  if (!textMentionsAnyTarget(existing, targets, isWin)) {
    return { changed: false, content: existing };
  }
  const root = parseJsonStoreObject(existing, { schema_version: 1 }, "muse trust store");
  if (root.projects === undefined) {
    return { changed: false, content: existing };
  }
  if (!isPlainObject(root.projects)) {
    throw new Error('muse trust store: expected "projects" to be an object');
  }

  let changed = false;
  for (const key of Object.keys(root.projects)) {
    if (matchesAnyTarget(key, targets, isWin)) {
      delete root.projects[key];
      changed = true;
    }
  }

  if (!changed) {
    return { changed: false, content: existing };
  }
  return { changed: true, content: `${JSON.stringify(root, null, 2)}\n` };
}

/**
 * @param {string} existing
 * @param {string[]} targets
 * @param {boolean} isWin
 * @returns {{ changed: boolean, content: string }}
 */
function forgetAgyJson(existing, targets, isWin) {
  if (!textMentionsAnyTarget(existing, targets, isWin)) {
    return { changed: false, content: existing };
  }
  const root = parseJsonStoreObject(existing, {}, "agy trust store");
  if (root.trustedWorkspaces === undefined) {
    return { changed: false, content: existing };
  }
  if (!Array.isArray(root.trustedWorkspaces)) {
    throw new Error('agy trust store: expected "trustedWorkspaces" to be an array');
  }

  const next = root.trustedWorkspaces.filter(
    (entry) => !(typeof entry === "string" && matchesAnyTarget(entry, targets, isWin)),
  );
  if (next.length === root.trustedWorkspaces.length) {
    return { changed: false, content: existing };
  }
  root.trustedWorkspaces = next;
  return { changed: true, content: `${JSON.stringify(root, null, 2)}\n` };
}

const BARE_KEY_CHAR_RE = /[A-Za-z0-9_-]/;
const HEX_DIGIT_RE = /^[0-9a-fA-F]+$/;

const TOML_HEX_RE = /^0x[0-9a-fA-F](?:_?[0-9a-fA-F])*$/;
const TOML_OCT_RE = /^0o[0-7](?:_?[0-7])*$/;
const TOML_BIN_RE = /^0b[01](?:_?[01])*$/;
const TOML_INT_RE = /^[+-]?(?:0|[1-9](?:_?[0-9])*)$/;
const TOML_FLOAT_RE =
  /^[+-]?(?:(?:0|[1-9](?:_?[0-9])*)(?:\.[0-9](?:_?[0-9])*(?:[eE][+-]?[0-9](?:_?[0-9])*)?|[eE][+-]?[0-9](?:_?[0-9])*)|inf|nan)$/;
const TOML_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TOML_TIME_RE = /^(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?$/;
const TOML_DATETIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:[Zz]|([+-])(\d{2}):(\d{2}))?$/;

/**
 * @param {number} year
 * @param {number} month
 * @param {number} day
 * @returns {boolean}
 */
function isValidCalendarDate(year, month, day) {
  if (month < 1 || month > 12 || day < 1) return false;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const maxDays = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  return day <= maxDays;
}

/**
 * @param {number} hour
 * @param {number} minute
 * @param {number} second
 * @returns {boolean}
 */
function isValidClockTime(hour, minute, second) {
  return hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59 && second >= 0 && second <= 60;
}

/**
 * @param {string} token
 * @returns {boolean}
 */
function isValidTomlTemporal(token) {
  const dm = TOML_DATE_RE.exec(token);
  if (dm) {
    return isValidCalendarDate(Number(dm[1]), Number(dm[2]), Number(dm[3]));
  }
  const tm = TOML_TIME_RE.exec(token);
  if (tm) {
    return isValidClockTime(Number(tm[1]), Number(tm[2]), tm[3] ? Number(tm[3]) : 0);
  }
  const dtm = TOML_DATETIME_RE.exec(token);
  if (dtm) {
    if (!isValidCalendarDate(Number(dtm[1]), Number(dtm[2]), Number(dtm[3]))) return false;
    if (!isValidClockTime(Number(dtm[4]), Number(dtm[5]), dtm[6] ? Number(dtm[6]) : 0)) return false;
    if (dtm[7]) {
      const oh = Number(dtm[8]);
      const om = Number(dtm[9]);
      if (oh > 23 || om > 59) return false;
    }
    return true;
  }
  return false;
}

/**
 * @param {string} str
 * @returns {string}
 */
function formatTomlString(str) {
  let out = '"';
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    const code = str.charCodeAt(i);
    if (ch === "\\") out += "\\\\";
    else if (ch === '"') out += '\\"';
    else if (ch === "\b") out += "\\b";
    else if (ch === "\t") out += "\\t";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\f") out += "\\f";
    else if (ch === "\r") out += "\\r";
    else if (code < 0x20 || code === 0x7f) {
      out += `\\u${code.toString(16).padStart(4, "0")}`;
    } else {
      out += ch;
    }
  }
  out += '"';
  return out;
}

/**
 * @param {string} key
 * @returns {string}
 */
function formatTomlKey(key) {
  if (/^[A-Za-z0-9_-]+$/.test(key)) return key;
  return formatTomlString(key);
}

/**
 * @typedef {object} TomlSection
 * @property {string[]} path
 * @property {number} headerStart
 * @property {number} headerEnd
 * @property {number} contentEnd
 * @property {boolean} isArrayTable
 */

/**
 * @typedef {object} TomlInlineNode
 * @property {number} openBrace
 * @property {number} closeBrace
 * @property {number} entryCount
 * @property {number} lastValueEnd
 * @property {number} trailingCommaOffset
 */

/**
 * @typedef {object} TomlNode
 * @property {"table" | "inline-table" | "array-table" | "scalar" | "array"} kind
 * @property {Map<string, TomlNode>} [children]
 * @property {boolean} [explicitHeader]
 * @property {boolean} [dottedDefined]
 * @property {TomlSection} [section]
 * @property {TomlInlineNode} [inlineNode]
 * @property {{ sectionPath: string[], prefixKeys: string[], insertOffset: number }} [dottedInsert]
 * @property {{ inlineNode: TomlInlineNode, prefixKeys: string[] }} [inlineDotted]
 */

/**
 * @param {string} src
 * @returns {{ root: TomlNode }}
 */
function parseTomlDocument(src) {
  let pos = src.startsWith("\uFEFF") ? 1 : 0;
  const len = src.length;

  /** @param {string} msg */
  function fail(msg) {
    throw new Error(`invalid TOML at offset ${pos}: ${msg}`);
  }

  function skipWs() {
    while (pos < len && (src[pos] === " " || src[pos] === "\t")) pos++;
  }

  function skipCommentToEol() {
    if (pos < len && src[pos] === "#") {
      while (pos < len && src[pos] !== "\n" && src[pos] !== "\r") pos++;
    }
  }

  function skipNewlinesAndComments() {
    while (pos < len) {
      skipWs();
      if (pos < len && src[pos] === "#") {
        skipCommentToEol();
      }
      if (pos < len && src[pos] === "\r") {
        pos++;
        if (pos < len && src[pos] === "\n") pos++;
        continue;
      }
      if (pos < len && src[pos] === "\n") {
        pos++;
        continue;
      }
      break;
    }
  }

  function expectEolOrEof() {
    skipWs();
    skipCommentToEol();
    if (pos >= len) return;
    if (src[pos] === "\r") {
      pos++;
      if (pos < len && src[pos] === "\n") pos++;
      return;
    }
    if (src[pos] === "\n") {
      pos++;
      return;
    }
    fail(`unexpected character "${src[pos]}" at end of line`);
  }

  /**
   * @param {boolean} allowNewlines
   * @returns {string}
   */
  function parseEscapeSequence(allowNewlines) {
    if (pos >= len) fail("unterminated escape sequence");
    const ch = src[pos++];
    if (ch === "b") return "\b";
    if (ch === "t") return "\t";
    if (ch === "n") return "\n";
    if (ch === "f") return "\f";
    if (ch === "r") return "\r";
    if (ch === "e") return "\x1b";
    if (ch === '"') return '"';
    if (ch === "\\") return "\\";
    if (ch === "x") {
      const hex = src.slice(pos, pos + 2);
      if (hex.length !== 2 || !HEX_DIGIT_RE.test(hex)) {
        fail(`invalid hex escape \\x${hex}`);
      }
      pos += 2;
      return String.fromCodePoint(parseInt(hex, 16));
    }
    if (ch === "u" || ch === "U") {
      const count = ch === "u" ? 4 : 8;
      const hex = src.slice(pos, pos + count);
      if (hex.length !== count || !HEX_DIGIT_RE.test(hex)) {
        fail(`invalid unicode escape \\${ch}${hex}`);
      }
      pos += count;
      const cp = parseInt(hex, 16);
      if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
        fail(`invalid unicode scalar value \\${ch}${hex}`);
      }
      return String.fromCodePoint(cp);
    }
    if (allowNewlines && (ch === " " || ch === "\t" || ch === "\r" || ch === "\n")) {
      let sawNewline = ch === "\r" || ch === "\n";
      while (pos < len) {
        const c = src[pos];
        if (c === " " || c === "\t") {
          pos++;
        } else if (c === "\r" || c === "\n") {
          sawNewline = true;
          pos++;
        } else {
          break;
        }
      }
      if (!sawNewline) fail("invalid backslash escape in multiline string");
      return "";
    }
    fail(`invalid escape sequence \\${ch}`);
  }

  /** @returns {string} */
  function parseBasicString() {
    pos++;
    let out = "";
    while (pos < len) {
      const ch = src[pos];
      if (ch === '"') {
        pos++;
        return out;
      }
      if (ch === "\\") {
        pos++;
        out += parseEscapeSequence(false);
        continue;
      }
      const code = src.charCodeAt(pos);
      if (ch === "\n" || ch === "\r" || (code < 0x20 && ch !== "\t") || code === 0x7f) {
        fail("unescaped control character or newline in basic string");
      }
      out += ch;
      pos++;
    }
    fail("unclosed basic string");
  }

  /** @returns {string} */
  function parseMultilineBasicString() {
    pos += 3;
    if (src[pos] === "\r" && src[pos + 1] === "\n") pos += 2;
    else if (src[pos] === "\n") pos++;

    let out = "";
    while (pos < len) {
      if (src[pos] === '"' && src[pos + 1] === '"' && src[pos + 2] === '"') {
        let quotes = 0;
        while (pos < len && src[pos] === '"') {
          quotes++;
          pos++;
        }
        if (quotes > 5) fail("too many quotes ending multiline basic string");
        out += '"'.repeat(quotes - 3);
        return out;
      }
      if (src[pos] === "\\") {
        pos++;
        out += parseEscapeSequence(true);
        continue;
      }
      const ch = src[pos];
      const code = src.charCodeAt(pos);
      if (code < 0x20 && ch !== "\t" && ch !== "\n" && ch !== "\r") {
        fail("unescaped control character in multiline basic string");
      }
      if (code === 0x7f) fail("unescaped DEL character in multiline basic string");
      out += ch;
      pos++;
    }
    fail("unclosed multiline basic string");
  }

  /** @returns {string} */
  function parseLiteralString() {
    pos++;
    let out = "";
    while (pos < len) {
      const ch = src[pos];
      if (ch === "'") {
        pos++;
        return out;
      }
      const code = src.charCodeAt(pos);
      if (ch === "\n" || ch === "\r" || (code < 0x20 && ch !== "\t") || code === 0x7f) {
        fail("unescaped control character or newline in literal string");
      }
      out += ch;
      pos++;
    }
    fail("unclosed literal string");
  }

  /** @returns {string} */
  function parseMultilineLiteralString() {
    pos += 3;
    if (src[pos] === "\r" && src[pos + 1] === "\n") pos += 2;
    else if (src[pos] === "\n") pos++;

    let out = "";
    while (pos < len) {
      if (src[pos] === "'" && src[pos + 1] === "'" && src[pos + 2] === "'") {
        let quotes = 0;
        while (pos < len && src[pos] === "'") {
          quotes++;
          pos++;
        }
        if (quotes > 5) fail("too many quotes ending multiline literal string");
        out += "'".repeat(quotes - 3);
        return out;
      }
      const ch = src[pos];
      const code = src.charCodeAt(pos);
      if (code < 0x20 && ch !== "\t" && ch !== "\n" && ch !== "\r") {
        fail("unescaped control character in multiline literal string");
      }
      if (code === 0x7f) fail("unescaped DEL character in multiline literal string");
      out += ch;
      pos++;
    }
    fail("unclosed multiline literal string");
  }

  /** @returns {string} */
  function parseKeySegment() {
    skipWs();
    if (pos >= len) fail("expected key");
    const ch = src[pos];
    if (ch === '"') return parseBasicString();
    if (ch === "'") return parseLiteralString();
    const start = pos;
    while (pos < len && BARE_KEY_CHAR_RE.test(src[pos])) pos++;
    if (pos === start) fail(`invalid key starting with "${ch}"`);
    return src.slice(start, pos);
  }

  /** @returns {string[]} */
  function parseDottedKey() {
    /** @type {string[]} */
    const keys = [parseKeySegment()];
    while (true) {
      skipWs();
      if (pos < len && src[pos] === ".") {
        pos++;
        keys.push(parseKeySegment());
      } else {
        break;
      }
    }
    return keys;
  }

  /**
   * @param {TomlNode} parent
   * @param {string[]} keys
   * @param {TomlNode} valueNode
   * @param {{ sectionPath: string[], prefixKeys: string[], insertOffset: number } | null} dottedCtx
   * @param {{ inlineNode: TomlInlineNode, prefixKeys: string[] } | null} [inlineCtx]
   */
  function insertIntoNode(parent, keys, valueNode, dottedCtx, inlineCtx = null) {
    let curr = parent;
    for (let i = 0; i < keys.length - 1; i++) {
      const seg = keys[i];
      if (!curr.children) fail("cannot traverse into non-table");
      let next = curr.children.get(seg);
      if (!next) {
        next = {
          kind: "table",
          children: new Map(),
          explicitHeader: false,
          dottedDefined: true,
        };
        if (dottedCtx) {
          next.dottedInsert = {
            sectionPath: dottedCtx.sectionPath,
            prefixKeys: [...dottedCtx.prefixKeys, ...keys.slice(0, i + 1)],
            insertOffset: dottedCtx.insertOffset,
          };
        }
        if (inlineCtx) {
          next.inlineDotted = {
            inlineNode: inlineCtx.inlineNode,
            prefixKeys: [...inlineCtx.prefixKeys, ...keys.slice(0, i + 1)],
          };
        }
        curr.children.set(seg, next);
      } else {
        if (next.kind !== "table") {
          fail(`cannot define dotted key inside non-table "${seg}"`);
        }
        if (next.explicitHeader) {
          fail(`cannot extend explicitly defined table "${seg}" via dotted key`);
        }
        if (dottedCtx && next.dottedInsert) {
          next.dottedInsert.insertOffset = dottedCtx.insertOffset;
        }
      }
      curr = next;
    }

    const leaf = keys[keys.length - 1];
    if (!curr.children) fail("cannot assign key on non-table");
    if (curr.children.has(leaf)) {
      fail(`duplicate key "${leaf}"`);
    }
    curr.children.set(leaf, valueNode);
  }

  /** @returns {TomlNode} */
  function parseValue() {
    skipWs();
    if (pos >= len) fail("expected value");
    const ch = src[pos];

    if (ch === '"') {
      if (src[pos + 1] === '"' && src[pos + 2] === '"') {
        parseMultilineBasicString();
      } else {
        parseBasicString();
      }
      return { kind: "scalar" };
    }

    if (ch === "'") {
      if (src[pos + 1] === "'" && src[pos + 2] === "'") {
        parseMultilineLiteralString();
      } else {
        parseLiteralString();
      }
      return { kind: "scalar" };
    }

    if (ch === "[") {
      pos++;
      while (true) {
        skipNewlinesAndComments();
        if (pos >= len) fail("unclosed array");
        if (src[pos] === "]") {
          pos++;
          return { kind: "array" };
        }
        parseValue();
        skipNewlinesAndComments();
        if (pos >= len) fail("unclosed array");
        if (src[pos] === ",") {
          pos++;
          continue;
        }
        if (src[pos] === "]") {
          pos++;
          return { kind: "array" };
        }
        fail(`expected "," or "]" in array, got "${src[pos]}"`);
      }
    }

    if (ch === "{") {
      const openBrace = pos;
      pos++;
      /** @type {TomlNode} */
      const node = {
        kind: "inline-table",
        children: new Map(),
        inlineNode: {
          openBrace,
          closeBrace: -1,
          entryCount: 0,
          lastValueEnd: openBrace + 1,
          trailingCommaOffset: -1,
        },
      };
      skipNewlinesAndComments();
      if (pos < len && src[pos] === "}") {
        node.inlineNode.closeBrace = pos;
        pos++;
        return node;
      }
      while (true) {
        skipNewlinesAndComments();
        if (pos >= len) {
          fail("unclosed inline table");
        }
        if (src[pos] === "}") {
          node.inlineNode.closeBrace = pos;
          pos++;
          return node;
        }
        const entryKeys = parseDottedKey();
        skipWs();
        if (pos >= len || src[pos] !== "=") fail('expected "=" in inline table');
        pos++;
        const entryVal = parseValue();
        node.inlineNode.lastValueEnd = pos;
        insertIntoNode(node, entryKeys, entryVal, null, {
          inlineNode: node.inlineNode,
          prefixKeys: [],
        });
        node.inlineNode.entryCount++;
        skipNewlinesAndComments();
        if (pos < len && src[pos] === ",") {
          const commaPos = pos;
          pos++;
          skipNewlinesAndComments();
          if (pos < len && src[pos] === "}") {
            node.inlineNode.trailingCommaOffset = commaPos;
            node.inlineNode.closeBrace = pos;
            pos++;
            return node;
          }
          continue;
        }
        if (pos < len && src[pos] === "}") {
          node.inlineNode.closeBrace = pos;
          pos++;
          return node;
        }
        fail(`expected "," or "}" in inline table, got "${src[pos] ?? "EOF"}"`);
      }
    }

    const start = pos;
    while (
      pos < len &&
      src[pos] !== " " &&
      src[pos] !== "\t" &&
      src[pos] !== "\r" &&
      src[pos] !== "\n" &&
      src[pos] !== "," &&
      src[pos] !== "]" &&
      src[pos] !== "}" &&
      src[pos] !== "#"
    ) {
      pos++;
    }
    let token = src.slice(start, pos);

    if (TOML_DATE_RE.test(token) && pos < len && src[pos] === " ") {
      const saved = pos;
      pos++;
      const timeStart = pos;
      while (
        pos < len &&
        src[pos] !== " " &&
        src[pos] !== "\t" &&
        src[pos] !== "\r" &&
        src[pos] !== "\n" &&
        src[pos] !== "," &&
        src[pos] !== "]" &&
        src[pos] !== "}" &&
        src[pos] !== "#"
      ) {
        pos++;
      }
      const maybeTime = src.slice(timeStart, pos);
      const combined = `${token} ${maybeTime}`;
      if (TOML_DATETIME_RE.test(combined)) {
        token = combined;
      } else {
        pos = saved;
      }
    }

    if (
      token === "true" ||
      token === "false" ||
      TOML_HEX_RE.test(token) ||
      TOML_OCT_RE.test(token) ||
      TOML_BIN_RE.test(token) ||
      TOML_INT_RE.test(token) ||
      TOML_FLOAT_RE.test(token) ||
      isValidTomlTemporal(token)
    ) {
      return { kind: "scalar" };
    }

    fail(`invalid value "${token}"`);
  }

  /** @type {TomlNode} */
  const root = { kind: "table", children: new Map(), explicitHeader: true };
  /** @type {TomlNode} */
  let currentTable = root;
  /** @type {TomlSection} */
  let currentSection = {
    path: [],
    headerStart: 0,
    headerEnd: 0,
    contentEnd: 0,
    isArrayTable: false,
  };

  /**
   * @param {string[]} headerPath
   * @param {boolean} isArrayTable
   * @param {TomlSection} section
   * @returns {TomlNode}
   */
  function enterSection(headerPath, isArrayTable, section) {
    let curr = root;
    for (let i = 0; i < headerPath.length - 1; i++) {
      const seg = headerPath[i];
      let next = curr.children.get(seg);
      if (!next) {
        next = { kind: "table", children: new Map(), explicitHeader: false };
        curr.children.set(seg, next);
      } else if (next.kind === "array-table") {
        const items = /** @type {TomlNode[]} */ (/** @type {unknown} */ (next).items);
        next = items[items.length - 1];
      } else if (next.kind !== "table") {
        fail(`cannot define table under non-table "${seg}"`);
      }
      curr = next;
    }

    const last = headerPath[headerPath.length - 1];
    const existing = curr.children.get(last);

    if (isArrayTable) {
      if (!existing) {
        /** @type {TomlNode} */
        const elem = { kind: "table", children: new Map(), explicitHeader: true, section };
        const arrNode = /** @type {TomlNode & { items: TomlNode[] }} */ ({
          kind: "array-table",
          items: [elem],
        });
        curr.children.set(last, arrNode);
        return elem;
      }
      if (existing.kind !== "array-table") {
        fail(`cannot redefine "${last}" as array of tables`);
      }
      const elem = { kind: "table", children: new Map(), explicitHeader: true, section };
      /** @type {TomlNode[]} */ (/** @type {unknown} */ (existing).items).push(elem);
      return elem;
    }

    if (!existing) {
      const created = { kind: "table", children: new Map(), explicitHeader: true, section };
      curr.children.set(last, created);
      return created;
    }
    if (existing.kind !== "table") {
      fail(`cannot redefine non-table "${last}" as table`);
    }
    if (existing.explicitHeader || existing.dottedDefined) {
      fail(`duplicate table header "${headerPath.join(".")}"`);
    }
    existing.explicitHeader = true;
    existing.section = section;
    return existing;
  }

  while (pos < len) {
    skipWs();
    if (pos >= len) break;

    if (src[pos] === "#") {
      skipCommentToEol();
      if (src[pos] === "\r") pos++;
      if (src[pos] === "\n") pos++;
      continue;
    }

    if (src[pos] === "\r") {
      pos++;
      if (pos < len && src[pos] === "\n") pos++;
      continue;
    }
    if (src[pos] === "\n") {
      pos++;
      continue;
    }

    if (src[pos] === "[") {
      const headerStart = pos;
      const isArrayTable = src[pos + 1] === "[";
      pos += isArrayTable ? 2 : 1;
      const headerPath = parseDottedKey();
      skipWs();
      if (isArrayTable) {
        if (src[pos] !== "]" || src[pos + 1] !== "]") {
          fail('expected "]]" to close array-of-tables header');
        }
        pos += 2;
      } else {
        if (src[pos] !== "]") fail('expected "]" to close table header');
        pos++;
      }
      const headerEnd = pos;
      skipWs();
      skipCommentToEol();
      const lineContentEnd = pos;
      expectEolOrEof();

      currentSection = {
        path: headerPath,
        headerStart,
        headerEnd,
        contentEnd: lineContentEnd,
        isArrayTable,
      };
      currentTable = enterSection(headerPath, isArrayTable, currentSection);
      continue;
    }

    const keys = parseDottedKey();
    skipWs();
    if (pos >= len || src[pos] !== "=") fail('expected "=" after key');
    pos++;
    const valueNode = parseValue();
    skipWs();
    skipCommentToEol();
    const lineContentEnd = pos;
    expectEolOrEof();

    currentSection.contentEnd = lineContentEnd;
    insertIntoNode(currentTable, keys, valueNode, {
      sectionPath: currentSection.path,
      prefixKeys: [],
      insertOffset: lineContentEnd,
    });
  }

  return { root };
}

/**
 * @param {string | null} existing
 * @param {{
 *   label: string,
 *   tableName: string,
 *   guardKey: string,
 *   fields: Array<{ key: string, value: string }>,
 *   dirs: string[],
 * }} spec
 * @returns {{ changed: boolean, content: string }}
 */
function editTomlTrust(existing, { label, tableName, guardKey, fields, dirs }) {
  if (existing !== null && existing.trim().length === 0) {
    throw new Error(`${label}: existing file is empty; refusing to overwrite`);
  }

  const rawSrc = existing ?? "";
  const src = rawSrc.startsWith("\uFEFF") ? rawSrc.slice(1) : rawSrc;
  const eol = src.includes("\r\n") ? "\r\n" : "\n";
  const { root } = parseTomlDocument(src);

  const tableNode = root.children?.get(tableName);
  if (tableNode && tableNode.kind !== "table" && tableNode.kind !== "inline-table") {
    throw new Error(`${label}: expected "${tableName}" to be a TOML table`);
  }

  /** @type {Map<number, { inlineNode: TomlInlineNode, parts: string[] }>} */
  const inlineEdits = new Map();
  /** @type {Map<number, string[]>} */
  const lineInsertEdits = new Map();
  /** @type {string[]} */
  const appendedBlocks = [];

  /**
   * @param {TomlInlineNode} inlineNode
   * @param {string} pairText
   */
  function queueInlineInsert(inlineNode, pairText) {
    let edit = inlineEdits.get(inlineNode.closeBrace);
    if (!edit) {
      edit = { inlineNode, parts: [] };
      inlineEdits.set(inlineNode.closeBrace, edit);
    }
    edit.parts.push(pairText);
  }

  /**
   * @param {number} offset
   * @param {string} line
   */
  function queueLineInsert(offset, line) {
    let lines = lineInsertEdits.get(offset);
    if (!lines) {
      lines = [];
      lineInsertEdits.set(offset, lines);
    }
    lines.push(line);
  }

  let changed = false;

  for (const dir of dirs) {
    const dirNode = tableNode?.children?.get(dir);
    if (dirNode) {
      if (dirNode.kind !== "table" && dirNode.kind !== "inline-table") {
        throw new Error(
          `${label}: expected ${tableName}[${JSON.stringify(dir)}] to be a TOML table`,
        );
      }
      if (dirNode.children?.has(guardKey)) {
        continue;
      }
      const missingFields = fields.filter((f) => !dirNode.children?.has(f.key));
      if (missingFields.length === 0) continue;

      changed = true;
      if (dirNode.kind === "inline-table" && dirNode.inlineNode) {
        for (const f of missingFields) {
          queueInlineInsert(dirNode.inlineNode, `${f.key} = ${f.value}`);
        }
      } else if (dirNode.inlineDotted) {
        const prefix = dirNode.inlineDotted.prefixKeys.map(formatTomlKey).join(".");
        for (const f of missingFields) {
          queueInlineInsert(dirNode.inlineDotted.inlineNode, `${prefix}.${f.key} = ${f.value}`);
        }
      } else if (dirNode.section) {
        for (const f of missingFields) {
          queueLineInsert(dirNode.section.contentEnd, `${f.key} = ${f.value}`);
        }
      } else if (dirNode.dottedDefined && dirNode.dottedInsert) {
        const prefix = dirNode.dottedInsert.prefixKeys.map(formatTomlKey).join(".");
        for (const f of missingFields) {
          queueLineInsert(dirNode.dottedInsert.insertOffset, `${prefix}.${f.key} = ${f.value}`);
        }
      } else {
        const header = `[${tableName}.${formatTomlString(dir)}]`;
        const body = missingFields.map((f) => `${f.key} = ${f.value}`).join(eol);
        appendedBlocks.push(`${header}${eol}${body}`);
      }
      continue;
    }

    changed = true;
    if (tableNode && tableNode.kind === "inline-table" && tableNode.inlineNode) {
      const inner = fields.map((f) => `${f.key} = ${f.value}`).join(", ");
      queueInlineInsert(tableNode.inlineNode, `${formatTomlString(dir)} = { ${inner} }`);
    } else {
      const header = `[${tableName}.${formatTomlString(dir)}]`;
      const body = fields.map((f) => `${f.key} = ${f.value}`).join(eol);
      appendedBlocks.push(`${header}${eol}${body}`);
    }
  }

  if (!changed) {
    return { changed: false, content: src };
  }

  /** @type {Array<{ offset: number, text: string }>} */
  const insertions = [];

  for (const [, edit] of inlineEdits.entries()) {
    const { inlineNode, parts } = edit;
    const isMultiline = src.slice(inlineNode.openBrace, inlineNode.closeBrace).includes("\n");
    if (inlineNode.entryCount === 0) {
      const joined = parts.join(", ");
      const prevCh = inlineNode.closeBrace > 0 ? src[inlineNode.closeBrace - 1] : "";
      const lead = prevCh === " " || prevCh === "\t" ? "" : " ";
      insertions.push({ offset: inlineNode.closeBrace, text: `${lead}${joined} ` });
    } else if (isMultiline) {
      const lineStart = src.lastIndexOf("\n", inlineNode.lastValueEnd - 1) + 1;
      const indentMatch = /^[ \t]*/.exec(src.slice(lineStart, inlineNode.lastValueEnd));
      const indent = indentMatch ? indentMatch[0] : "  ";
      if (inlineNode.trailingCommaOffset !== -1) {
        const block = parts.map((p) => `${eol}${indent}${p},`).join("");
        insertions.push({ offset: inlineNode.trailingCommaOffset + 1, text: block });
      } else {
        const block = parts.map((p) => `,${eol}${indent}${p}`).join("");
        insertions.push({ offset: inlineNode.lastValueEnd, text: block });
      }
    } else if (inlineNode.trailingCommaOffset !== -1) {
      const joined = parts.join(", ");
      insertions.push({ offset: inlineNode.trailingCommaOffset, text: `, ${joined}` });
    } else {
      const joined = parts.join(", ");
      insertions.push({ offset: inlineNode.lastValueEnd, text: `, ${joined}` });
    }
  }

  for (const [offset, lines] of lineInsertEdits.entries()) {
    insertions.push({ offset, text: `${eol}${lines.join(eol)}` });
  }

  insertions.sort((a, b) => b.offset - a.offset);
  let out = src;
  for (const ins of insertions) {
    out = out.slice(0, ins.offset) + ins.text + out.slice(ins.offset);
  }

  if (appendedBlocks.length > 0) {
    const joinedBlocks = appendedBlocks.join(`${eol}${eol}`);
    if (out.length === 0) {
      out = `${joinedBlocks}${eol}`;
    } else {
      const endsWithNewline = out.endsWith("\n");
      const endsWithBlankLine = out.endsWith("\n\n") || out.endsWith("\r\n\r\n");
      const sep = endsWithBlankLine ? "" : endsWithNewline ? eol : `${eol}${eol}`;
      out = `${out}${sep}${joinedBlocks}${eol}`;
    }
  } else if (out.length > 0 && !out.endsWith("\n")) {
    out += eol;
  }

  parseTomlDocument(out);

  return { changed: true, content: out };
}

/**
 * Preapprove folder trust for an agent CLI and return any non-fatal warnings.
 * Never throws for folder-trust errors.
 *
 * @param {Io} io
 * @param {{
 *   kind: string | null | undefined,
 *   repo: string,
 *   worktree: string,
 *   workingDir: string,
 *   env: Record<string, string | undefined>,
 * }} opts
 * @returns {Promise<string[]>}
 */
export async function preapprove(io, opts) {
  const rawKind = opts?.kind;
  if (typeof rawKind !== "string" || rawKind.trim().length === 0) {
    return ["unknown agent kind; skipping folder trust preapproval"];
  }

  const normalizedKind = rawKind.trim().toLowerCase();
  const store = Object.hasOwn(STORE_BY_KIND, normalizedKind)
    ? STORE_BY_KIND[normalizedKind]
    : null;

  if (!store) {
    if (KNOWN_KIND_SET.has(normalizedKind)) {
      return [];
    }
    return [`agent "${rawKind}" has no known folder-trust store; skipping preapproval`];
  }

  try {
    const rawDirs =
      store.key === "repo" ? [opts.repo] : [opts.worktree, opts.workingDir];
    /** @type {string[]} */
    const uniqueRaw = [];
    for (const dir of rawDirs) {
      if (typeof dir === "string" && dir.length > 0 && !uniqueRaw.includes(dir)) {
        uniqueRaw.push(dir);
      }
    }
    if (uniqueRaw.length === 0) return [];

    const e = opts.env ?? {};
    const envHome =
      io?.os === "windows"
        ? (typeof e.USERPROFILE === "string" && e.USERPROFILE) ||
          (typeof e.HOME === "string" && e.HOME) ||
          (typeof e.HOMEDRIVE === "string" &&
          e.HOMEDRIVE &&
          typeof e.HOMEPATH === "string" &&
          e.HOMEPATH
            ? e.HOMEDRIVE + e.HOMEPATH
            : "")
        : typeof e.HOME === "string" && e.HOME.length > 0
          ? e.HOME
          : "";

    const rawOverride =
      store.dirEnv && e && typeof e[store.dirEnv] === "string" ? e[store.dirEnv] : "";
    const trimmedOverride = rawOverride.trim().replace(/^['"]+|['"]+$/g, "").trim();

    let storePath;
    /** @type {string[]} */
    let dirs;
    /** @type {{ content: string | null } | undefined} */
    let initialRead;

    if (envHome) {
      storePath = resolveStorePath(store, {
        io,
        home: envHome,
        env: opts.env,
        workingDir: opts.workingDir,
      });
      dirs = await expandCanonicalDirs(io, rawDirs);
      if (dirs.length === 0) return [];
    } else {
      if (trimmedOverride.length > 0) {
        resolveStorePath(store, {
          io,
          home: io?.os === "windows" ? "C:\\placeholder" : "/placeholder",
          env: opts.env,
          workingDir: opts.workingDir,
        });
      }

      const probeCfg = JSON.stringify({
        home: null,
        storePath: null,
        override: trimmedOverride || null,
        homeDir: store.homeDir,
        file: store.file,
        workingDir: opts.workingDir ?? null,
      });
      const probeRes = await execJs(io, PREAPPROVE_PROBE_SCRIPT, [probeCfg, ...uniqueRaw]).catch(() => null);
      let probed = null;
      if (probeRes && probeRes.code === 0 && probeRes.stdout.trim().length > 0) {
        try {
          probed = JSON.parse(probeRes.stdout);
        } catch {
          probed = null;
        }
      }

      if (probed && typeof probed === "object") {
        if (probed.error) throw new Error(probed.error);
        storePath = resolveStorePath(store, {
          io,
          home: probed.home,
          env: opts.env,
          workingDir: opts.workingDir,
        });
        if (probed.readError) {
          await io.read(storePath);
          throw new Error(`failed to read "${storePath}": ${probed.readError}`);
        }
        dirs = [];
        const canonical = Array.isArray(probed.canonical) ? probed.canonical : [];
        for (let i = 0; i < uniqueRaw.length; i++) {
          const raw = uniqueRaw[i];
          if (!dirs.includes(raw)) dirs.push(raw);
          const canon = canonical[i];
          if (typeof canon === "string" && canon.length > 0 && !dirs.includes(canon)) {
            dirs.push(canon);
          }
        }
        initialRead = { content: typeof probed.existing === "string" ? probed.existing : null };
      } else {
        const home = await resolveHome(io, opts.env);
        storePath = resolveStorePath(store, {
          io,
          home,
          env: opts.env,
          workingDir: opts.workingDir,
        });
        dirs = await expandCanonicalDirs(io, rawDirs);
        if (dirs.length === 0) return [];
      }
    }

    await updateStore(
      io,
      storePath,
      (existing) => {
        /** @type {{ changed: boolean, content: string }} */
        let result;
        if (store.kind === "claude") {
          result = editClaudeJson(existing, dirs);
        } else if (store.kind === "muse") {
          result = editMuseJson(existing, dirs);
        } else if (store.kind === "agy") {
          result = editAgyJson(existing, dirs);
        } else if (store.kind === "codex") {
          result = editTomlTrust(existing, {
            label: "codex trust store",
            tableName: "projects",
            guardKey: "trust_level",
            fields: [{ key: "trust_level", value: '"trusted"' }],
            dirs,
          });
        } else {
          const nowSec = Math.floor(Date.now() / 1000);
          result = editTomlTrust(existing, {
            label: "grok trust store",
            tableName: "folders",
            guardKey: "trusted",
            fields: [
              { key: "trusted", value: "true" },
              { key: "decided_at", value: String(nowSec) },
            ],
            dirs,
          });
        }

        return result;
      },
      initialRead,
    );
    return [];
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return [`${store.kind} folder trust warning: ${message}`];
  }
}

/**
 * Remove trust entries keyed by `opts.worktree` across all worktree-keyed agent stores.
 * Leaves repo-keyed stores untouched and continues past per-store errors.
 *
 * @param {Io} io
 * @param {{
 *   worktree: string,
 *   env: Record<string, string | undefined>,
 * }} opts
 * @returns {Promise<void>}
 */
export async function forgetTrust(io, opts) {
  const worktree = opts?.worktree;
  if (typeof worktree !== "string" || worktree.trim().length === 0) {
    return;
  }

  let home;
  try {
    home = await resolveHome(io, opts.env);
  } catch {
    return;
  }

  const targets = await expandCanonicalDirs(io, [worktree]);
  if (targets.length === 0) return;

  const isWin = io?.os === "windows";
  const worktreeStores = STORES.filter((store) => store.key === "worktree");

  for (const store of worktreeStores) {
    try {
      const storePath = resolveStorePath(store, {
        io,
        home,
        env: opts.env,
        workingDir: worktree,
      });
      await updateStore(io, storePath, (existing) => {
        if (existing === null || !textMentionsAnyTarget(existing, targets, isWin)) return null;
        return store.kind === "muse"
          ? forgetMuseJson(existing, targets, isWin)
          : forgetAgyJson(existing, targets, isWin);
      });
    } catch {
    }
  }
}
