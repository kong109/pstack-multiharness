#!/usr/bin/env bun

import { execFile as nodeExecFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir, hostname, tmpdir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export const DEFAULT_PREFIX = "probe-55-";
const DEFAULT_TIMEOUT_MS = 20000;
const DEFAULT_WAIT_TIMEOUT_MS = 15000;

const OS_TO_ROLE = Object.freeze({
  linux: "the Linux host",
  macos: "the macOS host",
  windows: "the Windows host",
});

const TMUX_TO_HERDR_KEYS = Object.freeze({
  Escape: "esc",
  Up: "up",
  BSpace: "backspace",
  "C-c": "ctrl+c",
  Enter: "enter",
});

const EPOCH_KEY_CANDIDATES = Object.freeze([
  "boot_id",
  "server_boot_id",
  "epoch",
  "started_at",
  "start_time",
  "server_id",
  "instance_id",
  "boot_epoch",
]);

export const OPERATIONS = Object.freeze([
  {
    id: "available",
    title: "Server reachability",
    contract: "Verify herdr server reachability, version, and protocol.",
  },
  {
    id: "exec",
    title: "Non-interactive exec",
    contract: "Run argv to completion with env, stdout, and exit code.",
  },
  {
    id: "put",
    title: "File transfer",
    contract: "Write a file on the target host and verify its contents.",
  },
  {
    id: "open",
    title: "Open windows/sessions",
    contract: "Open window, split panes, session, focus/no-focus, and argv launch.",
  },
  {
    id: "send",
    title: "Send text & submit",
    contract: "Send text with submit and optional bracketed paste.",
  },
  {
    id: "keys",
    title: "Send translated keys",
    contract: "Translate tmux key names and interrupt a running process with C-c.",
  },
  {
    id: "capture",
    title: "Capture pane output",
    contract: "Read recent unwrapped plain text and ANSI output from a pane.",
  },
  {
    id: "status",
    title: "AgentObservation status",
    contract: "Inspect state, changedAt, activeAt, now, title, and foreground app.",
  },
  {
    id: "watch",
    title: "Event stream / watch",
    contract: "Subscribe to live events or check remote wait primitives.",
  },
  {
    id: "alive",
    title: "Pane liveness",
    contract: "Confirm pane get succeeds while open and fails cleanly after close.",
  },
  {
    id: "rename",
    title: "Rename objects",
    contract: "Rename workspace, tab, and pane and verify updated labels.",
  },
  {
    id: "focus",
    title: "Focus objects",
    contract: "Focus workspace/tab (restoring prior focus) and test pane focus.",
  },
  {
    id: "close",
    title: "Close objects",
    contract: "Close pane, tab, and workspace and verify disappearance from list.",
  },
  {
    id: "isCurrent",
    title: "Caller context detection",
    contract: "Inspect HERDR_* env vars and pane current inside a pane.",
  },
  {
    id: "split",
    title: "Split panes",
    contract: "Split right with ratio/cwd/env and split down, then capture and close.",
  },
  {
    id: "adopt",
    title: "Adopt existing native ID",
    contract: "Read-only lookup of a pre-existing workspace/pane ID.",
  },
  {
    id: "find",
    title: "Find by exact label",
    contract: "Locate probe-owned and pre-existing workspaces/tabs by exact label.",
  },
  {
    id: "epoch",
    title: "Server restart epoch",
    contract: "Check snapshot, status, and ping for a restart-sensitive boot ID.",
  },
]);

const SHELL_DIALECTS = Object.freeze({
  posix: {
    ready(tok) {
      return `printf '%s%s\\n' 'P55RDY_' '${tok}'`;
    },
    exec(tok, argValue) {
      return `sh -c 'printf "%s%s\\n" "P55S_" "$1"; printf "ARG=%s ENV=%s\\n" "$2" "$PROBE_55_VAR"; exit 42' _ '${tok}' '${argValue}'; rc=$?; printf '%s%s:%d\\n' 'P55E_' '${tok}' "$rc"`;
    },
    put(tok, fileName, b64) {
      return `p="\${TMPDIR:-/tmp}/${fileName}"; (printf '%s' '${b64}' | base64 -d > "$p" 2>/dev/null || printf '%s' '${b64}' | base64 -D > "$p"); rd=$(base64 < "$p" | tr -d '\\r\\n'); rm -f "$p"; if [ -e "$p" ]; then rem=exists; else rem=gone; fi; printf '%s%s:%s:%s\\n' 'P55PUT_' '${tok}' "$rd" "$rem"`;
    },
    removeTemp(fileName) {
      return `rm -f "\${TMPDIR:-/tmp}/${fileName}"`;
    },
    sendSingle(tok) {
      return `printf '%s%s\\n' 'P55SND_' '${tok}'`;
    },
    sendMultiline(tok) {
      return `printf '%s%s\\n' 'P55ML1_' '${tok}'\nprintf '%s%s\\n' 'P55ML2_' '${tok}'`;
    },
    sleep(tok) {
      return `printf '%s%s\\n' 'P55SLP_' '${tok}'; sleep 30`;
    },
    afterInterrupt(tok) {
      return `printf '%s%s\\n' 'P55INT_' '${tok}'`;
    },
    ansiMarker(tok) {
      return `printf '\\033[32m%s%s\\033[0m\\n' 'P55CAP_' '${tok}'`;
    },
    isCurrent(tok) {
      return `if command -v herdr >/dev/null 2>&1; then cur=$(herdr pane current --current 2>/dev/null | tr -d '\\r\\n'); has=1; else cur=missing; has=0; fi; printf '%s%s|ENV=%s|WS=%s|TAB=%s|PANE=%s|HAS=%s|CUR=%s\\n' 'P55CUR_' '${tok}' "\${HERDR_ENV:-}" "\${HERDR_WORKSPACE_ID:-}" "\${HERDR_TAB_ID:-}" "\${HERDR_PANE_ID:-}" "$has" "$cur"`;
    },
    splitEnv(tok) {
      return `printf '%s%s:%s\\n' 'P55SPL_' '${tok}' "\${PROBE_55_SPLIT:-}"`;
    },
    toolchain(tok) {
      return `for t in git gh node; do if command -v "$t" >/dev/null 2>&1; then v=$("$t" --version 2>&1 | head -n 1); printf '%s%s:%s:1:%s\\n' 'P55TC_' '${tok}' "$t" "$v"; else printf '%s%s:%s:0:missing\\n' 'P55TC_' '${tok}' "$t"; fi; done; printf '%s%s\\n' 'P55TCD_' '${tok}'`;
    },
  },
  windows: {
    ready(tok) {
      return `Write-Output ('P55RDY_' + '${tok}')`;
    },
    exec(tok, argValue) {
      return `Write-Output ('P55S_' + '${tok}'); Write-Output ('ARG=${argValue} ENV=' + $env:PROBE_55_VAR); cmd /c exit 42; Write-Output ('P55E_' + '${tok}' + ':' + $LASTEXITCODE)`;
    },
    put(tok, fileName, b64) {
      return `$p = Join-Path $env:TEMP '${fileName}'; [IO.File]::WriteAllBytes($p, [Convert]::FromBase64String('${b64}')); $rd = [Convert]::ToBase64String([IO.File]::ReadAllBytes($p)); Remove-Item -LiteralPath $p -Force; $rem = if (Test-Path -LiteralPath $p) { 'exists' } else { 'gone' }; Write-Output ('P55PUT_' + '${tok}' + ':' + $rd + ':' + $rem)`;
    },
    removeTemp(fileName) {
      return `$p = Join-Path $env:TEMP '${fileName}'; if (Test-Path -LiteralPath $p) { Remove-Item -LiteralPath $p -Force }`;
    },
    sendSingle(tok) {
      return `Write-Output ('P55SND_' + '${tok}')`;
    },
    sendMultiline(tok) {
      return `Write-Output ('P55ML1_' + '${tok}')\nWrite-Output ('P55ML2_' + '${tok}')`;
    },
    sleep(tok) {
      return `Write-Output ('P55SLP_' + '${tok}'); Start-Sleep -Seconds 30`;
    },
    afterInterrupt(tok) {
      return `Write-Output ('P55INT_' + '${tok}')`;
    },
    ansiMarker(tok) {
      return `Write-Output ("$([char]27)[32m" + 'P55CAP_' + '${tok}' + "$([char]27)[0m")`;
    },
    isCurrent(tok) {
      return `$c = Get-Command herdr -ErrorAction SilentlyContinue; if ($c) { $has = '1'; $cur = ((herdr pane current --current 2>$null) -join '') } else { $has = '0'; $cur = 'missing' }; Write-Output ('P55CUR_' + '${tok}' + '|ENV=' + $env:HERDR_ENV + '|WS=' + $env:HERDR_WORKSPACE_ID + '|TAB=' + $env:HERDR_TAB_ID + '|PANE=' + $env:HERDR_PANE_ID + '|HAS=' + $has + '|CUR=' + $cur)`;
    },
    splitEnv(tok) {
      return `Write-Output ('P55SPL_' + '${tok}' + ':' + $env:PROBE_55_SPLIT)`;
    },
    toolchain(tok) {
      return `foreach ($t in @('git','gh','node')) { $c = Get-Command $t -ErrorAction SilentlyContinue; if ($c) { $v = (& $t --version 2>&1 | Select-Object -First 1); Write-Output ('P55TC_' + '${tok}' + ':' + $t + ':1:' + $v) } else { Write-Output ('P55TC_' + '${tok}' + ':' + $t + ':0:missing') } }; Write-Output ('P55TCD_' + '${tok}')`;
    },
  },
});

function dialectForOs(osName) {
  return osName === "windows" ? SHELL_DIALECTS.windows : SHELL_DIALECTS.posix;
}

function normalizePlatform(platform = process.platform) {
  if (platform === "darwin" || platform === "macos") return "macos";
  if (platform === "win32" || platform === "windows") return "windows";
  if (platform === "linux") return "linux";
  return String(platform);
}

function stripYamlValue(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    const inner = trimmed.slice(1, -1);
    return trimmed.startsWith('"')
      ? inner.replace(/\\(["\\])/g, "$1")
      : inner.replace(/''/g, "'");
  }
  const commentIdx = trimmed.search(/\s+#/);
  return (commentIdx >= 0 ? trimmed.slice(0, commentIdx) : trimmed).trim();
}

function parseRawHostsBlock(yamlText) {
  const entries = [];
  if (typeof yamlText !== "string" || !yamlText.trim()) return entries;

  const lines = yamlText.split(/\r?\n/);
  let inHosts = false;
  let hostIndent = null;
  let propIndent = null;
  let current = null;

  for (const line of lines) {
    if (!line.trim() || line.trim().startsWith("#")) continue;

    const indent = line.match(/^(\s*)/)[1].length;
    const trimmed = line.trim();

    if (indent === 0) {
      if (/^hosts\s*:/.test(trimmed)) {
        inHosts = true;
        hostIndent = null;
        propIndent = null;
        current = null;
      } else {
        inHosts = false;
        current = null;
      }
      continue;
    }

    if (!inHosts) continue;

    if (hostIndent === null) {
      hostIndent = indent;
    }

    if (indent === hostIndent) {
      const m = trimmed.match(/^([^:#\s][^:]*?)\s*:\s*(.*)$/);
      if (!m) continue;
      current = {
        hostKey: stripYamlValue(m[1]),
        os: null,
        projects: null,
        herdr: null,
      };
      propIndent = null;
      entries.push(current);
      continue;
    }

    if (indent > hostIndent && current) {
      if (propIndent === null) {
        propIndent = indent;
      }
      if (indent !== propIndent) continue;
      const m = trimmed.match(/^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/);
      if (!m) continue;
      const key = m[1];
      const val = stripYamlValue(m[2]);
      if (!val) continue;
      if (key === "os") current.os = normalizePlatform(val.toLowerCase());
      else if (key === "projects") current.projects = val;
      else if (key === "herdr") current.herdr = val;
    }
  }

  return entries;
}

export function parseHostsConfig(yamlText, localPlatform = process.platform) {
  const targets = [
    {
      role: "the controller",
      os: normalizePlatform(localPlatform),
      machine: null,
      hostKey: null,
      projects: null,
    },
  ];

  const rawHosts = parseRawHostsBlock(yamlText);
  const roleCounts = new Map();

  for (const host of rawHosts) {
    if (!host.herdr) continue;
    const baseRole = OS_TO_ROLE[host.os] ?? `the ${host.os ?? "remote"} host`;
    const count = (roleCounts.get(baseRole) ?? 0) + 1;
    roleCounts.set(baseRole, count);
    const role = count === 1 ? baseRole : `${baseRole} #${count}`;
    targets.push({
      role,
      os: host.os ?? "linux",
      machine: host.herdr,
      hostKey: host.hostKey,
      projects: host.projects,
    });
  }

  return targets;
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function addPathVariants(set, value) {
  if (!value || typeof value !== "string") return;
  const trimmed = value.replace(/[\\/]+$/, "");
  if (trimmed.length < 2) return;
  set.add(trimmed);
  if (trimmed.includes("\\")) set.add(trimmed.replace(/\\/g, "/"));
  if (trimmed.includes("/")) set.add(trimmed.replace(/\//g, "\\"));
}

function inferHomeFromPath(pathValue) {
  if (!pathValue || typeof pathValue !== "string") return null;
  const posix = pathValue.match(/^(\/(?:Users|home)\/[^/\\]+)/);
  if (posix) return posix[1];
  const win = pathValue.match(/^([A-Za-z]:[\\/]+Users[\\/]+[^/\\]+)/i);
  if (win) return win[1];
  return null;
}

function inferAccountFromPath(pathValue) {
  if (!pathValue || typeof pathValue !== "string") return null;
  const posix = pathValue.match(/^\/(?:Users|home)\/([^/\\]+)/);
  if (posix) return posix[1];
  const win = pathValue.match(/^[A-Za-z]:[\\/]+Users[\\/]+([^/\\]+)/i);
  if (win) return win[1];
  return null;
}

function collectSecrets(yamlText, targets = [], extra = {}) {
  const hosts = new Set();
  const machines = new Set();
  const projects = new Set();
  const homes = new Set();
  const accounts = new Set();

  for (const raw of parseRawHostsBlock(yamlText ?? "")) {
    if (raw.hostKey) hosts.add(raw.hostKey);
    if (raw.herdr) machines.add(raw.herdr);
    if (raw.projects) {
      projects.add(raw.projects);
      const inferredHome = inferHomeFromPath(raw.projects);
      if (inferredHome) homes.add(inferredHome);
      const inferredAcct = inferAccountFromPath(raw.projects);
      if (inferredAcct) accounts.add(inferredAcct);
    }
  }

  for (const target of targets) {
    if (target.hostKey) hosts.add(target.hostKey);
    if (target.machine) machines.add(target.machine);
    if (target.projects) {
      projects.add(target.projects);
      const inferredHome = inferHomeFromPath(target.projects);
      if (inferredHome) homes.add(inferredHome);
      const inferredAcct = inferAccountFromPath(target.projects);
      if (inferredAcct) accounts.add(inferredAcct);
    }
  }

  for (const v of extra.hosts ?? []) if (v) hosts.add(v);
  for (const v of extra.machines ?? []) if (v) machines.add(v);
  for (const v of extra.projects ?? []) if (v) projects.add(v);
  for (const v of extra.homes ?? []) if (v) homes.add(v);
  for (const v of extra.accounts ?? []) if (v) accounts.add(v);

  return {
    hosts: [...hosts],
    machines: [...machines],
    projects: [...projects],
    homes: [...homes],
    accounts: [...accounts],
  };
}

export function sanitizeText(text, secrets = {}) {
  if (typeof text !== "string") return text;
  if (!text) return text;

  const rules = [];
  const projectPaths = new Set();
  const homePaths = new Set();
  const hostLabels = new Set();
  const accounts = new Set();

  for (const p of secrets.projects ?? []) addPathVariants(projectPaths, p);
  for (const h of secrets.homes ?? []) addPathVariants(homePaths, h);
  for (const m of secrets.machines ?? []) if (m && m.length >= 2) hostLabels.add(m);
  for (const h of secrets.hosts ?? []) if (h && h.length >= 2) hostLabels.add(h);
  for (const a of secrets.accounts ?? []) {
    if (a && a.length >= 2) {
      accounts.add(a);
      addPathVariants(homePaths, `/Users/${a}`);
      addPathVariants(homePaths, `/home/${a}`);
      addPathVariants(homePaths, `C:\\Users\\${a}`);
    }
  }

  const pathTokens = [
    ...[...projectPaths].map((token) => ({ token, replacement: "<projects>", ci: /^[A-Za-z]:/.test(token) })),
    ...[...homePaths].map((token) => ({ token, replacement: "<home>", ci: /^[A-Za-z]:/.test(token) })),
  ].sort((a, b) => b.token.length - a.token.length);

  for (const item of pathTokens) {
    rules.push({
      regex: new RegExp(escapeRegExp(item.token), item.ci ? "gi" : "g"),
      replacement: item.replacement,
    });
  }

  const hostTokens = [...hostLabels].sort((a, b) => b.length - a.length);
  for (const token of hostTokens) {
    rules.push({
      regex: new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(token)}(?![A-Za-z0-9_])`, "gi"),
      replacement: "<host>",
    });
  }

  const accountTokens = [...accounts].sort((a, b) => b.length - a.length);
  for (const token of accountTokens) {
    rules.push({
      regex: new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(token)}(?![A-Za-z0-9_])`, "g"),
      replacement: "<home>",
    });
  }

  let out = text;
  for (const rule of rules) {
    out = out.replace(rule.regex, rule.replacement);
  }
  return out;
}

function sanitizeDeep(value, secrets) {
  if (typeof value === "string") return sanitizeText(value, secrets);
  if (Array.isArray(value)) return value.map((item) => sanitizeDeep(item, secrets));
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = sanitizeDeep(v, secrets);
    }
    return out;
  }
  return value;
}

function defaultExecFile(file, args, options) {
  return new Promise((resolvePromise) => {
    nodeExecFile(
      file,
      args,
      {
        encoding: "utf8",
        maxBuffer: 10 * 1024 * 1024,
        timeout: options?.timeout ?? DEFAULT_TIMEOUT_MS,
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolvePromise({ exitCode: 0, stdout: stdout ?? "", stderr: stderr ?? "", timedOut: false });
          return;
        }
        const exitCode = typeof error.code === "number" ? error.code : 1;
        const timedOut = Boolean(error.killed && error.signal === "SIGTERM");
        resolvePromise({
          exitCode,
          stdout: stdout ?? "",
          stderr: stderr || error.message || "",
          timedOut,
          spawnError: typeof error.code === "string" ? error.code : null,
        });
      },
    );
  });
}

function tryParseJson(text) {
  if (typeof text !== "string") return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

export function createHerdrRunner({
  execFile = defaultExecFile,
  machine = null,
  session = null,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  function buildArgs(args, opts = {}) {
    if (opts.localOnly) return [...args];
    if (machine) return ["--machine", machine, ...args];
    if (session) return ["--session", session, ...args];
    return [...args];
  }

  async function run(args, opts = {}) {
    const finalArgs = buildArgs(args, opts);
    const callTimeout = opts.timeoutMs ?? timeoutMs;
    const start = performance.now();
    const res = await execFile("herdr", finalArgs, { timeout: callTimeout });
    const durationMs = Math.round((performance.now() - start) * 10) / 10;

    const stdout = res.stdout ?? "";
    const stderr = res.stderr ?? "";
    const exitCode = res.exitCode ?? (res.ok ? 0 : 1);
    const ok = exitCode === 0;
    const json = tryParseJson(stdout);
    const errorJson = ok ? null : tryParseJson(stderr);
    const errorCode = errorJson?.error?.code ?? errorJson?.code ?? res.spawnError ?? null;
    const errorMessage = ok
      ? null
      : errorJson?.error?.message ?? errorJson?.message ?? (stderr.trim() || `exit ${exitCode}`);

    return {
      ok,
      exitCode,
      args: finalArgs,
      durationMs,
      stdout,
      stderr,
      json,
      errorJson,
      errorCode,
      errorMessage,
      timedOut: Boolean(res.timedOut),
    };
  }

  return {
    machine,
    session,
    timeoutMs,
    buildArgs,
    run,
    runLocal(args, opts = {}) {
      return run(args, { ...opts, localOnly: true });
    },
  };
}

function callHerdrSocket(socketPath, requestObj, { timeoutMs = 3000, waitForLines = 1, onAfterFirstLine = null } = {}) {
  return new Promise((resolvePromise) => {
    const start = performance.now();
    const responses = [];
    let buffer = "";
    let settled = false;
    let hookTriggered = false;

    const finish = (payload) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolvePromise({
        ...payload,
        durationMs: Math.round((performance.now() - start) * 10) / 10,
      });
    };

    const socket = createConnection(socketPath);
    const timer = setTimeout(() => {
      finish({ ok: responses.length > 0, responses, timedOut: true, error: responses.length ? null : "socket timeout" });
    }, timeoutMs);

    socket.on("connect", () => {
      socket.write(`${JSON.stringify(requestObj)}\n`);
    });

    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let idx = buffer.indexOf("\n");
      while (idx >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (line) {
          responses.push(tryParseJson(line) ?? { raw: line });
          if (responses.length === 1 && typeof onAfterFirstLine === "function" && !hookTriggered) {
            hookTriggered = true;
            Promise.resolve(onAfterFirstLine()).catch(() => {});
          }
          if (responses.length >= waitForLines) {
            finish({ ok: true, responses, timedOut: false, error: null });
            return;
          }
        }
        idx = buffer.indexOf("\n");
      }
    });

    socket.on("error", (err) => {
      finish({ ok: false, responses, timedOut: false, error: err.message });
    });

    socket.on("close", () => {
      if (!settled) {
        finish({ ok: responses.length > 0, responses, timedOut: false, error: responses.length ? null : "socket closed" });
      }
    });
  });
}

class SessionTracker {
  constructor(basePrefix, runSuffix) {
    this.basePrefix = basePrefix;
    this.runPrefix = `${basePrefix}${runSuffix}-`;
    this.allWorkspaces = new Set();
    this.allTabs = new Set();
    this.allPanes = new Set();
    this.openWorkspaces = new Set();
    this.openTabs = new Set();
    this.openPanes = new Set();
    this.openTempFiles = new Set();
  }

  label(name) {
    return `${this.runPrefix}${name}`;
  }

  trackWorkspace(id) {
    if (!id) return;
    this.allWorkspaces.add(id);
    this.openWorkspaces.add(id);
  }

  trackTab(id) {
    if (!id) return;
    this.allTabs.add(id);
    this.openTabs.add(id);
  }

  trackPane(id) {
    if (!id) return;
    this.allPanes.add(id);
    this.openPanes.add(id);
  }

  untrackWorkspace(id) {
    this.openWorkspaces.delete(id);
  }

  untrackTab(id) {
    this.openTabs.delete(id);
  }

  untrackPane(id) {
    this.openPanes.delete(id);
  }

  trackTempFile(name) {
    if (name) this.openTempFiles.add(name);
  }

  untrackTempFile(name) {
    this.openTempFiles.delete(name);
  }

  async cleanupAndVerify(runner, hostOs) {
    const closed = { panes: 0, tabs: 0, workspaces: 0, tempFiles: 0 };
    const closeErrors = [];

    if (this.openTempFiles.size > 0 && this.openPanes.size > 0) {
      const dialect = dialectForOs(hostOs);
      const helperPane = [...this.openPanes][0];
      for (const fileName of [...this.openTempFiles]) {
        const res = await runner.run(["pane", "run", helperPane, dialect.removeTemp(fileName)]);
        if (res.ok) {
          this.openTempFiles.delete(fileName);
          closed.tempFiles += 1;
        }
      }
    }

    for (const paneId of [...this.openPanes].reverse()) {
      const res = await runner.run(["pane", "close", paneId]);
      if (res.ok) {
        closed.panes += 1;
        this.openPanes.delete(paneId);
      } else if (!isNotFoundError(res)) {
        closeErrors.push(`pane close ${paneId}: ${res.errorMessage}`);
      } else {
        this.openPanes.delete(paneId);
      }
    }

    for (const tabId of [...this.openTabs].reverse()) {
      const res = await runner.run(["tab", "close", tabId]);
      if (res.ok) {
        closed.tabs += 1;
        this.openTabs.delete(tabId);
      } else if (!isNotFoundError(res)) {
        closeErrors.push(`tab close ${tabId}: ${res.errorMessage}`);
      } else {
        this.openTabs.delete(tabId);
      }
    }

    for (const wsId of [...this.openWorkspaces].reverse()) {
      const res = await runner.run(["workspace", "close", wsId]);
      if (res.ok) {
        closed.workspaces += 1;
        this.openWorkspaces.delete(wsId);
      } else if (!isNotFoundError(res)) {
        closeErrors.push(`workspace close ${wsId}: ${res.errorMessage}`);
      } else {
        this.openWorkspaces.delete(wsId);
      }
    }

    const listErrors = [];
    const leaked = { workspaces: [], tabs: [], panes: [], tempFiles: [...this.openTempFiles] };

    const wsListRes = await runner.run(["workspace", "list"]);
    if (!wsListRes.ok) {
      listErrors.push(`workspace list: ${wsListRes.errorMessage}`);
    } else {
      for (const ws of wsListRes.json?.result?.workspaces ?? []) {
        if (this.allWorkspaces.has(ws.workspace_id) || matchesPrefix(ws.label, this.basePrefix)) {
          leaked.workspaces.push({ id: ws.workspace_id, label: ws.label ?? null });
        }
      }
    }

    const tabListRes = await runner.run(["tab", "list"]);
    if (!tabListRes.ok) {
      listErrors.push(`tab list: ${tabListRes.errorMessage}`);
    } else {
      for (const tab of tabListRes.json?.result?.tabs ?? []) {
        if (this.allTabs.has(tab.tab_id) || matchesPrefix(tab.label, this.basePrefix)) {
          leaked.tabs.push({ id: tab.tab_id, label: tab.label ?? null });
        }
      }
    }

    const paneListRes = await runner.run(["pane", "list"]);
    if (!paneListRes.ok) {
      listErrors.push(`pane list: ${paneListRes.errorMessage}`);
    } else {
      for (const pane of paneListRes.json?.result?.panes ?? []) {
        if (
          this.allPanes.has(pane.pane_id) ||
          matchesPrefix(pane.label, this.basePrefix) ||
          matchesPrefix(pane.title, this.basePrefix)
        ) {
          leaked.panes.push({ id: pane.pane_id, label: pane.label ?? null });
        }
      }
    }

    const hasLeaks =
      leaked.workspaces.length > 0 ||
      leaked.tabs.length > 0 ||
      leaked.panes.length > 0 ||
      leaked.tempFiles.length > 0;

    return {
      ok: !hasLeaks && listErrors.length === 0,
      prefix: this.runPrefix,
      closed,
      leaked,
      closeErrors,
      listErrors,
    };
  }
}

function isNotFoundError(res) {
  const code = String(res?.errorCode ?? "").toLowerCase();
  const msg = String(res?.errorMessage ?? "").toLowerCase();
  return code.includes("not_found") || msg.includes("not found");
}

function extractPaneReadText(res) {
  if (!res?.ok) return "";
  if (typeof res.json?.result?.read?.text === "string") {
    return res.json.result.read.text;
  }
  return typeof res.stdout === "string" ? res.stdout : "";
}

function matchesPrefix(value, prefix) {
  return typeof value === "string" && value.includes(prefix);
}

function sleep(ms) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((r) => setTimeout(r, ms));
}

function makeToken(ctx, tag) {
  ctx.seq += 1;
  return `${ctx.runSuffix}_${tag}_${ctx.seq}`;
}

async function waitForShellReady(ctx, paneId) {
  const tok = makeToken(ctx, "rdy");
  const expected = `P55RDY_${tok}`;
  const cmd = ctx.dialect.ready(tok);

  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (attempt > 0) await sleep(ctx.settleMs * 2);
    const runRes = await ctx.runner.run(["pane", "run", paneId, cmd]);
    if (!runRes.ok) return { ok: false, error: runRes.errorMessage };
    const waitRes = await ctx.runner.run(
      [
        "pane",
        "wait-output",
        paneId,
        "--match",
        expected,
        "--source",
        "recent-unwrapped",
        "--lines",
        "80",
        "--timeout",
        String(Math.min(ctx.waitTimeoutMs, 8000)),
      ],
      { timeoutMs: Math.min(ctx.waitTimeoutMs, 8000) + 5000 },
    );
    if (waitRes.ok) return { ok: true, attempts: attempt + 1 };
  }
  return { ok: false, error: "shell ready marker timed out" };
}

async function createWorkspaceWithCwdFallback(ctx, { label, cwd, focus = false, env = null }) {
  const build = (useCwd) => {
    const args = ["workspace", "create", "--label", label];
    if (useCwd && cwd) args.push("--cwd", cwd);
    if (env) {
      for (const [k, v] of Object.entries(env)) args.push("--env", `${k}=${v}`);
    }
    args.push(focus ? "--focus" : "--no-focus");
    return args;
  };
  let res = await ctx.runner.run(build(Boolean(cwd)));
  if (!res.ok && cwd) {
    res = await ctx.runner.run(build(false));
  }
  if (res.ok) {
    const r = res.json?.result ?? {};
    ctx.tracker.trackWorkspace(r.workspace?.workspace_id);
    ctx.tracker.trackTab(r.tab?.tab_id);
    ctx.tracker.trackPane(r.root_pane?.pane_id);
  }
  return res;
}

async function createTabWithCwdFallback(ctx, { workspaceId, label, cwd, focus = false, env = null }) {
  const build = (useCwd) => {
    const args = ["tab", "create", "--workspace", workspaceId, "--label", label];
    if (useCwd && cwd) args.push("--cwd", cwd);
    if (env) {
      for (const [k, v] of Object.entries(env)) args.push("--env", `${k}=${v}`);
    }
    args.push(focus ? "--focus" : "--no-focus");
    return args;
  };
  let res = await ctx.runner.run(build(Boolean(cwd)));
  if (!res.ok && cwd) {
    res = await ctx.runner.run(build(false));
  }
  if (res.ok) {
    const r = res.json?.result ?? {};
    ctx.tracker.trackTab(r.tab?.tab_id);
    ctx.tracker.trackPane(r.root_pane?.pane_id);
  }
  return res;
}

async function splitPaneWithCwdFallback(ctx, paneId, { direction = "right", ratio = null, cwd = null, env = null, focus = false }) {
  const build = (useCwd) => {
    const args = ["pane", "split", paneId, "--direction", direction];
    if (ratio !== null && ratio !== undefined) args.push("--ratio", String(ratio));
    if (useCwd && cwd) args.push("--cwd", cwd);
    if (env) {
      for (const [k, v] of Object.entries(env)) args.push("--env", `${k}=${v}`);
    }
    args.push(focus ? "--focus" : "--no-focus");
    return args;
  };
  let res = await ctx.runner.run(build(Boolean(cwd)));
  if (!res.ok && cwd) {
    res = await ctx.runner.run(build(false));
  }
  if (res.ok) {
    ctx.tracker.trackPane(res.json?.result?.pane?.pane_id);
  }
  return res;
}

async function restorePriorFocus(ctx) {
  const prior = ctx.priorFocus;
  if (!prior) return;
  if (prior.workspaceId) {
    await ctx.runner.run(["workspace", "focus", prior.workspaceId]);
  }
  if (prior.tabId) {
    await ctx.runner.run(["tab", "focus", prior.tabId]);
  }
}

function getSchemaMethods(schema) {
  const variants = schema?.schemas?.request?.oneOf ?? schema?.schemas?.request?.anyOf ?? [];
  return variants
    .map((v) => v?.properties?.method?.const)
    .filter((m) => typeof m === "string");
}

function getSchemaRequestDef(schema, method) {
  const variants = schema?.schemas?.request?.oneOf ?? schema?.schemas?.request?.anyOf ?? [];
  const found = variants.find((v) => v?.properties?.method?.const === method);
  const ref = found?.properties?.params?.$ref;
  if (!ref) return null;
  const defName = ref.split("/").pop();
  return schema?.schemas?.request?.$defs?.[defName] ?? null;
}

function findEpochFields(obj, pathPrefix = "") {
  const found = [];
  if (!obj || typeof obj !== "object") return found;
  for (const [k, v] of Object.entries(obj)) {
    const full = pathPrefix ? `${pathPrefix}.${k}` : k;
    if (EPOCH_KEY_CANDIDATES.includes(k.toLowerCase())) {
      found.push({ path: full, value: v });
    }
    if (v && typeof v === "object" && !Array.isArray(v)) {
      found.push(...findEpochFields(v, full));
    }
  }
  return found;
}

function opResult(operation, { status, native, durationMs, summary, details = {}, error = null }) {
  return {
    operation,
    status,
    native,
    durationMs: Math.round((durationMs ?? 0) * 10) / 10,
    summary,
    details,
    error,
  };
}

async function probeAvailable(ctx) {
  const start = performance.now();
  const snapRes = await ctx.runner.run(["api", "snapshot"]);

  let metaRes;
  if (ctx.target.machine) {
    metaRes = await ctx.runner.runLocal(["machine", "status", ctx.target.machine, "--json"]);
  } else {
    metaRes = await ctx.runner.run(["status", "--json"]);
  }

  const schemaRes = await ctx.runner.run(["api", "schema", "--json"], { localOnly: true });
  if (schemaRes.ok && schemaRes.json) {
    ctx.schema = schemaRes.json;
    ctx.schemaMethods = getSchemaMethods(schemaRes.json);
  }

  const durationMs = performance.now() - start;

  if (!snapRes.ok) {
    ctx.reachable = false;
    return opResult("available", {
      status: "error",
      native: true,
      durationMs,
      summary: `Unreachable: ${snapRes.errorMessage}`,
      details: {
        snapshotErrorCode: snapRes.errorCode,
        metaOk: metaRes.ok,
        metaError: metaRes.errorMessage,
      },
      error: snapRes.errorMessage,
    });
  }

  const snapshot = snapRes.json?.result?.snapshot ?? {};
  ctx.reachable = true;
  ctx.initialSnapshot = snapshot;
  ctx.priorFocus = {
    workspaceId: snapshot.focused_workspace_id ?? null,
    tabId: snapshot.focused_tab_id ?? null,
    paneId: snapshot.focused_pane_id ?? null,
  };
  ctx.existingWorkspace = (snapshot.workspaces ?? [])[0] ?? null;
  ctx.existingTab = (snapshot.tabs ?? [])[0] ?? null;
  ctx.existingPane = (snapshot.panes ?? [])[0] ?? null;
  ctx.serverMeta = metaRes.json ?? null;
  ctx.socketPath = !ctx.target.machine ? metaRes.json?.server?.socket ?? null : null;

  const version = snapshot.version ?? metaRes.json?.server?.version ?? null;
  const protocol = snapshot.protocol ?? metaRes.json?.server?.protocol ?? ctx.schema?.protocol ?? null;
  ctx.version = version;
  ctx.protocol = protocol;

  return opResult("available", {
    status: "works",
    native: true,
    durationMs,
    summary: `Reachable (v${version ?? "?"}, protocol ${protocol ?? "?"})`,
    details: {
      version,
      protocol,
      socketPresent: Boolean(ctx.socketPath),
      metaCommandOk: metaRes.ok,
      existingCounts: {
        workspaces: (snapshot.workspaces ?? []).length,
        tabs: (snapshot.tabs ?? []).length,
        panes: (snapshot.panes ?? []).length,
      },
    },
  });
}

async function probeOpen(ctx) {
  const start = performance.now();

  const sessLabel = ctx.tracker.label("sess");
  const wsRes = await createWorkspaceWithCwdFallback(ctx, {
    label: sessLabel,
    cwd: ctx.defaultCwd,
    focus: false,
  });
  if (!wsRes.ok) {
    return opResult("open", {
      status: "error",
      native: true,
      durationMs: performance.now() - start,
      summary: `workspace create failed: ${wsRes.errorMessage}`,
      error: wsRes.errorMessage,
    });
  }

  const wsId = wsRes.json?.result?.workspace?.workspace_id;
  const wsTabId = wsRes.json?.result?.tab?.tab_id;
  const wsPaneId = wsRes.json?.result?.root_pane?.pane_id;
  ctx.baseWorkspaceId = wsId;
  ctx.baseWorkspaceLabel = sessLabel;
  ctx.baseTabId = wsTabId;
  ctx.basePaneId = wsPaneId;

  const bgWsGet = await ctx.runner.run(["workspace", "get", wsId]);
  const bgSnap = await ctx.runner.run(["api", "snapshot"]);
  const bgWorkspaceFocused = bgWsGet.json?.result?.workspace?.focused ?? null;
  const focusPreservedOnNoFocus = ctx.priorFocus?.workspaceId
    ? bgSnap.json?.result?.snapshot?.focused_workspace_id === ctx.priorFocus.workspaceId
    : bgWorkspaceFocused === false;

  const tabLabel = ctx.tracker.label("tab");
  const tabRes = await createTabWithCwdFallback(ctx, {
    workspaceId: wsId,
    label: tabLabel,
    cwd: ctx.defaultCwd,
    focus: false,
  });
  const windowTabId = tabRes.json?.result?.tab?.tab_id ?? null;
  const windowPaneId = tabRes.json?.result?.root_pane?.pane_id ?? null;
  ctx.windowTabId = windowTabId;
  ctx.windowTabLabel = tabLabel;
  ctx.windowPaneId = windowPaneId;

  let twoPaneId = null;
  let twoPaneOk = false;
  if (windowPaneId) {
    const splitRes = await splitPaneWithCwdFallback(ctx, windowPaneId, {
      direction: "right",
      cwd: ctx.defaultCwd,
      focus: false,
    });
    twoPaneOk = splitRes.ok;
    twoPaneId = splitRes.json?.result?.pane?.pane_id ?? null;
  }

  let frontFocusVerified = false;
  let frontWsId = null;
  try {
    const frontRes = await createWorkspaceWithCwdFallback(ctx, {
      label: ctx.tracker.label("front"),
      cwd: ctx.defaultCwd,
      focus: true,
    });
    if (frontRes.ok) {
      frontWsId = frontRes.json?.result?.workspace?.workspace_id ?? null;
      const frontSnap = await ctx.runner.run(["api", "snapshot"]);
      const frontGet = frontWsId ? await ctx.runner.run(["workspace", "get", frontWsId]) : null;
      frontFocusVerified =
        frontSnap.json?.result?.snapshot?.focused_workspace_id === frontWsId ||
        frontGet?.json?.result?.workspace?.focused === true;
    }
  } finally {
    await restorePriorFocus(ctx);
    if (frontWsId) {
      const closeFront = await ctx.runner.run(["workspace", "close", frontWsId]);
      if (closeFront.ok) ctx.tracker.untrackWorkspace(frontWsId);
    }
  }

  const wsCreateProps = Object.keys(getSchemaRequestDef(ctx.schema, "workspace.create")?.properties ?? {});
  const tabCreateProps = Object.keys(getSchemaRequestDef(ctx.schema, "tab.create")?.properties ?? {});
  const paneSplitProps = Object.keys(getSchemaRequestDef(ctx.schema, "pane.split")?.properties ?? {});
  const directArgvSupported = [...wsCreateProps, ...tabCreateProps, ...paneSplitProps].some((k) =>
    ["argv", "command", "cmd", "program"].includes(k),
  );

  const shellReady = await waitForShellReady(ctx, wsPaneId);

  const allLayoutOk = wsRes.ok && tabRes.ok && twoPaneOk && frontFocusVerified;
  const durationMs = performance.now() - start;

  return opResult("open", {
    status: allLayoutOk ? (directArgvSupported ? "works" : "partial") : "error",
    native: true,
    durationMs,
    summary: allLayoutOk
      ? `session/window/2-pane/focus/no-focus ok; direct argv launch ${directArgvSupported ? "supported" : "not supported natively"}`
      : `Layout probe incomplete (ws=${wsRes.ok}, tab=${tabRes.ok}, split=${twoPaneOk}, focus=${frontFocusVerified})`,
    details: {
      sessionCreated: wsRes.ok,
      windowCreated: tabRes.ok,
      twoPaneCreated: twoPaneOk,
      twoPaneIdPresent: Boolean(twoPaneId),
      noFocusPreservedPrior: focusPreservedOnNoFocus,
      backgroundFocusedFlag: bgWorkspaceFocused,
      frontFocusVerified,
      directArgvSupported,
      schemaCreateParams: {
        workspaceCreate: wsCreateProps,
        tabCreate: tabCreateProps,
        paneSplit: paneSplitProps,
      },
      shellReady,
    },
  });
}

async function probeExec(ctx) {
  const start = performance.now();
  const hasNativeExec = ctx.schemaMethods.some((m) => /(^|\.)(exec|run_command)(\.|$)/.test(m));

  if (!ctx.basePaneId) {
    return opResult("exec", {
      status: "skipped",
      native: false,
      durationMs: performance.now() - start,
      summary: "Skipped: no base probe pane available",
    });
  }

  const splitRes = await splitPaneWithCwdFallback(ctx, ctx.basePaneId, {
    direction: "right",
    cwd: ctx.defaultCwd,
    env: { PROBE_55_VAR: "ok55" },
    focus: false,
  });
  if (!splitRes.ok) {
    return opResult("exec", {
      status: "error",
      native: false,
      durationMs: performance.now() - start,
      summary: `Could not open exec probe pane: ${splitRes.errorMessage}`,
      error: splitRes.errorMessage,
    });
  }

  const execPaneId = splitRes.json?.result?.pane?.pane_id;
  try {
    await waitForShellReady(ctx, execPaneId);
    const tok = makeToken(ctx, "exec");
    const cmd = ctx.dialect.exec(tok, "hello-arg");
    const runRes = await ctx.runner.run(["pane", "run", execPaneId, cmd]);
    if (!runRes.ok) {
      return opResult("exec", {
        status: "error",
        native: false,
        durationMs: performance.now() - start,
        summary: `pane run failed: ${runRes.errorMessage}`,
        error: runRes.errorMessage,
      });
    }

    const endPrefix = `P55E_${tok}:`;
    const waitRes = await ctx.runner.run(
      [
        "pane",
        "wait-output",
        execPaneId,
        "--match",
        endPrefix,
        "--source",
        "recent-unwrapped",
        "--lines",
        "80",
        "--timeout",
        String(ctx.waitTimeoutMs),
      ],
      { timeoutMs: ctx.waitTimeoutMs + 5000 },
    );

    const readRes = await ctx.runner.run([
      "pane",
      "read",
      execPaneId,
      "--source",
      "recent-unwrapped",
      "--lines",
      "80",
    ]);
    const text = extractPaneReadText(readRes);
    const startMarker = `P55S_${tok}`;
    const startIdx = text.indexOf(startMarker);
    const endMatch = text.match(new RegExp(`${escapeRegExp(endPrefix)}(\\d+)`));
    const exitCode = endMatch ? Number(endMatch[1]) : null;
    const body =
      startIdx >= 0 && endMatch
        ? text.slice(startIdx + startMarker.length, endMatch.index).trim()
        : "";
    const argOk = body.includes("ARG=hello-arg");
    const envOk = body.includes("ENV=ok55");
    const codeOk = exitCode === 42;
    const workaroundOk = waitRes.ok && readRes.ok && argOk && envOk && codeOk;

    return opResult("exec", {
      status: workaroundOk ? "workaround" : "error",
      native: hasNativeExec,
      durationMs: performance.now() - start,
      summary: workaroundOk
        ? "No native exec RPC; pane run + sentinel workaround captured argv, env=ok55, and exit code 42"
        : `Pane exec workaround failed (wait=${waitRes.ok}, arg=${argOk}, env=${envOk}, exitCode=${exitCode})`,
      details: {
        nativeExecRpc: hasNativeExec,
        workaroundOk,
        argOk,
        envOk,
        parsedExitCode: exitCode,
        capturedStdout: body,
      },
      error: workaroundOk ? null : waitRes.errorMessage ?? readRes.errorMessage ?? "unexpected exec output",
    });
  } finally {
    const closeRes = await ctx.runner.run(["pane", "close", execPaneId]);
    if (closeRes.ok) ctx.tracker.untrackPane(execPaneId);
  }
}

async function probePut(ctx) {
  const start = performance.now();
  const hasNativePut = ctx.schemaMethods.some((m) => /(^|\.)(file|upload|put|transfer|copy_file)(\.|$)/.test(m));

  if (!ctx.basePaneId) {
    return opResult("put", {
      status: "skipped",
      native: false,
      durationMs: performance.now() - start,
      summary: "Skipped: no base probe pane available",
    });
  }

  const payload = "probe-55-payload\nline-2\n";
  const b64 = Buffer.from(payload, "utf8").toString("base64");
  const fileName = `${ctx.tracker.runPrefix}put.txt`;
  ctx.tracker.trackTempFile(fileName);

  const tok = makeToken(ctx, "put");
  const cmd = ctx.dialect.put(tok, fileName, b64);
  const runRes = await ctx.runner.run(["pane", "run", ctx.basePaneId, cmd]);
  if (!runRes.ok) {
    return opResult("put", {
      status: "error",
      native: false,
      durationMs: performance.now() - start,
      summary: `pane run failed: ${runRes.errorMessage}`,
      error: runRes.errorMessage,
    });
  }

  const marker = `P55PUT_${tok}:`;
  const waitRes = await ctx.runner.run(
    [
      "pane",
      "wait-output",
      ctx.basePaneId,
      "--match",
      marker,
      "--source",
      "recent-unwrapped",
      "--lines",
      "80",
      "--timeout",
      String(ctx.waitTimeoutMs),
    ],
    { timeoutMs: ctx.waitTimeoutMs + 5000 },
  );

  const readRes = await ctx.runner.run([
    "pane",
    "read",
    ctx.basePaneId,
    "--source",
    "recent-unwrapped",
    "--lines",
    "80",
  ]);
  const text = extractPaneReadText(readRes);
  const match = text.match(new RegExp(`${escapeRegExp(marker)}([A-Za-z0-9+/=]+):(gone|exists)`));
  const readbackMatches = Boolean(match && match[1] === b64);
  const removed = Boolean(match && match[2] === "gone");
  if (removed) {
    ctx.tracker.untrackTempFile(fileName);
  }
  const ok = waitRes.ok && readbackMatches && removed;

  return opResult("put", {
    status: ok ? "workaround" : "error",
    native: hasNativePut,
    durationMs: performance.now() - start,
    summary: ok
      ? "No native file-transfer RPC; base64 pane-write roundtrip verified and temp file removed"
      : `Base64 pane-write workaround failed (wait=${waitRes.ok}, match=${readbackMatches}, removed=${removed})`,
    details: {
      nativePutRpc: hasNativePut,
      tempFileName: fileName,
      readbackMatches,
      removed,
    },
    error: ok ? null : waitRes.errorMessage ?? "base64 verification or cleanup failed",
  });
}

async function probeSend(ctx) {
  const start = performance.now();
  if (!ctx.basePaneId) {
    return opResult("send", {
      status: "skipped",
      native: true,
      durationMs: performance.now() - start,
      summary: "Skipped: no base probe pane available",
    });
  }

  const tok = makeToken(ctx, "snd");
  const sendTextRes = await ctx.runner.run([
    "pane",
    "send-text",
    ctx.basePaneId,
    ctx.dialect.sendSingle(tok),
  ]);
  const sendEnterRes = await ctx.runner.run(["pane", "send-keys", ctx.basePaneId, "enter"]);
  const waitSingle = await ctx.runner.run(
    [
      "pane",
      "wait-output",
      ctx.basePaneId,
      "--match",
      `P55SND_${tok}`,
      "--source",
      "recent-unwrapped",
      "--lines",
      "60",
      "--timeout",
      String(ctx.waitTimeoutMs),
    ],
    { timeoutMs: ctx.waitTimeoutMs + 5000 },
  );

  const mlTok = makeToken(ctx, "ml");
  const mlSendRes = await ctx.runner.run([
    "pane",
    "send-text",
    ctx.basePaneId,
    ctx.dialect.sendMultiline(mlTok),
  ]);
  const mlEnterRes = mlSendRes.ok
    ? await ctx.runner.run(["pane", "send-keys", ctx.basePaneId, "enter"])
    : { ok: false };
  let multilineDelivered = false;
  if (mlSendRes.ok && mlEnterRes.ok) {
    await ctx.runner.run(
      [
        "pane",
        "wait-output",
        ctx.basePaneId,
        "--match",
        `P55ML2_${mlTok}`,
        "--source",
        "recent-unwrapped",
        "--lines",
        "60",
        "--timeout",
        String(ctx.waitTimeoutMs),
      ],
      { timeoutMs: ctx.waitTimeoutMs + 5000 },
    );
    const mlRead = await ctx.runner.run([
      "pane",
      "read",
      ctx.basePaneId,
      "--source",
      "recent-unwrapped",
      "--lines",
      "60",
    ]);
    const mlText = extractPaneReadText(mlRead);
    multilineDelivered = mlText.includes(`P55ML1_${mlTok}`) && mlText.includes(`P55ML2_${mlTok}`);
  }

  const sendTextProps = Object.keys(getSchemaRequestDef(ctx.schema, "pane.send_text")?.properties ?? {});
  const agentPromptProps = Object.keys(getSchemaRequestDef(ctx.schema, "agent.prompt")?.properties ?? {});
  const nativeBracketedPasteFlag = sendTextProps.some((k) => k.includes("paste"));

  const singleOk = sendTextRes.ok && sendEnterRes.ok && waitSingle.ok;

  return opResult("send", {
    status: singleOk ? (nativeBracketedPasteFlag ? "works" : "partial") : "error",
    native: true,
    durationMs: performance.now() - start,
    summary: singleOk
      ? `pane send-text + enter works; multiline sent raw (delivered=${multilineDelivered}), no native bracketed-paste flag (agent.prompt handles agent submits)`
      : `pane send-text/enter failed (${sendTextRes.errorMessage ?? sendEnterRes.errorMessage ?? waitSingle.errorMessage})`,
    details: {
      singleLineOk: singleOk,
      multilineAccepted: mlSendRes.ok && mlEnterRes.ok,
      multilineDelivered,
      nativeBracketedPasteFlag,
      paneSendTextParams: sendTextProps,
      agentPromptParams: agentPromptProps,
    },
    error: singleOk ? null : sendTextRes.errorMessage ?? sendEnterRes.errorMessage ?? waitSingle.errorMessage,
  });
}

async function probeKeys(ctx) {
  const start = performance.now();
  if (!ctx.basePaneId) {
    return opResult("keys", {
      status: "skipped",
      native: true,
      durationMs: performance.now() - start,
      summary: "Skipped: no base probe pane available",
    });
  }

  const keyChecks = {};
  for (const [tmuxKey, herdrKey] of Object.entries(TMUX_TO_HERDR_KEYS)) {
    const res = await ctx.runner.run(["pane", "send-keys", ctx.basePaneId, herdrKey]);
    keyChecks[tmuxKey] = { herdrKey, ok: res.ok, errorCode: res.errorCode };
  }

  const tok = makeToken(ctx, "key");
  const sleepRun = await ctx.runner.run(["pane", "run", ctx.basePaneId, ctx.dialect.sleep(tok)]);
  const waitSleep = await ctx.runner.run(
    [
      "pane",
      "wait-output",
      ctx.basePaneId,
      "--match",
      `P55SLP_${tok}`,
      "--source",
      "recent-unwrapped",
      "--lines",
      "60",
      "--timeout",
      String(ctx.waitTimeoutMs),
    ],
    { timeoutMs: ctx.waitTimeoutMs + 5000 },
  );

  const intStart = performance.now();
  const ctrlCRes = await ctx.runner.run(["pane", "send-keys", ctx.basePaneId, "ctrl+c"]);
  await sleep(ctx.settleMs);
  const afterRun = await ctx.runner.run(["pane", "run", ctx.basePaneId, ctx.dialect.afterInterrupt(tok)]);
  const waitAfter = await ctx.runner.run(
    [
      "pane",
      "wait-output",
      ctx.basePaneId,
      "--match",
      `P55INT_${tok}`,
      "--source",
      "recent-unwrapped",
      "--lines",
      "60",
      "--timeout",
      String(Math.min(ctx.waitTimeoutMs, 10000)),
    ],
    { timeoutMs: Math.min(ctx.waitTimeoutMs, 10000) + 5000 },
  );
  const interruptElapsedMs = Math.round((performance.now() - intStart) * 10) / 10;

  const allKeysOk = Object.values(keyChecks).every((k) => k.ok);
  const interruptOk = sleepRun.ok && waitSleep.ok && ctrlCRes.ok && afterRun.ok && waitAfter.ok && interruptElapsedMs < 15000;
  const ok = allKeysOk && interruptOk;

  return opResult("keys", {
    status: ok ? "works" : "error",
    native: true,
    durationMs: performance.now() - start,
    summary: ok
      ? `Translated keys accepted (Enter/Escape/C-c/BSpace/Up); ctrl+c interrupted 30s sleep in ${interruptElapsedMs}ms`
      : `Key probe failed (allKeysOk=${allKeysOk}, interruptOk=${interruptOk})`,
    details: {
      translations: keyChecks,
      interruptOk,
      interruptElapsedMs,
    },
    error: ok ? null : ctrlCRes.errorMessage ?? waitAfter.errorMessage ?? "interrupt check failed",
  });
}

async function probeCapture(ctx) {
  const start = performance.now();
  if (!ctx.basePaneId) {
    return opResult("capture", {
      status: "skipped",
      native: true,
      durationMs: performance.now() - start,
      summary: "Skipped: no base probe pane available",
    });
  }

  const tok = makeToken(ctx, "cap");
  const expected = `P55CAP_${tok}`;
  await ctx.runner.run(["pane", "run", ctx.basePaneId, ctx.dialect.ansiMarker(tok)]);
  const waitRes = await ctx.runner.run(
    [
      "pane",
      "wait-output",
      ctx.basePaneId,
      "--match",
      expected,
      "--source",
      "recent-unwrapped",
      "--lines",
      "50",
      "--timeout",
      String(ctx.waitTimeoutMs),
    ],
    { timeoutMs: ctx.waitTimeoutMs + 5000 },
  );

  const plainRes = await ctx.runner.run([
    "pane",
    "read",
    ctx.basePaneId,
    "--source",
    "recent-unwrapped",
    "--lines",
    "50",
  ]);
  const ansiRes = await ctx.runner.run([
    "pane",
    "read",
    ctx.basePaneId,
    "--source",
    "recent-unwrapped",
    "--lines",
    "50",
    "--format",
    "ansi",
  ]);

  const plainText = extractPaneReadText(plainRes);
  const ansiText = extractPaneReadText(ansiRes);
  const plainHasMarker = plainText.includes(expected);
  const ansiHasMarker = ansiText.includes(expected);
  const ansiHasEscape = /\x1b\[/.test(ansiText);
  const ok = waitRes.ok && plainRes.ok && ansiRes.ok && plainHasMarker && ansiHasMarker;

  return opResult("capture", {
    status: ok ? "works" : "error",
    native: true,
    durationMs: performance.now() - start,
    summary: ok
      ? `pane read recent-unwrapped text & ansi verified (ansiEscapes=${ansiHasEscape})`
      : `pane read failed (plain=${plainHasMarker}, ansi=${ansiHasMarker})`,
    details: {
      plainOk: plainRes.ok && plainHasMarker,
      ansiOk: ansiRes.ok && ansiHasMarker,
      ansiHasEscape,
      revision: plainRes.json?.result?.read?.revision ?? null,
    },
    error: ok ? null : plainRes.errorMessage ?? ansiRes.errorMessage ?? waitRes.errorMessage,
  });
}

async function probeStatus(ctx) {
  const start = performance.now();
  if (!ctx.basePaneId) {
    return opResult("status", {
      status: "skipped",
      native: true,
      durationMs: performance.now() - start,
      summary: "Skipped: no base probe pane available",
    });
  }

  const paneGet = await ctx.runner.run(["pane", "get", ctx.basePaneId]);
  const agentGet = await ctx.runner.run(["agent", "get", ctx.basePaneId]);
  const procInfo = await ctx.runner.run(["pane", "process-info", "--pane", ctx.basePaneId]);
  const snapRes = await ctx.runner.run(["api", "snapshot"]);

  const pane = paneGet.json?.result?.pane ?? {};
  const processInfo = procInfo.json?.result?.process_info ?? {};
  const agentStatusEnum =
    ctx.schema?.schemas?.success_response?.$defs?.AgentStatus?.enum ?? [
      "idle",
      "working",
      "blocked",
      "done",
      "unknown",
    ];
  const agentInfoProps = Object.keys(
    ctx.schema?.schemas?.success_response?.$defs?.AgentInfo?.properties ?? {},
  );
  const paneInfoProps = Object.keys(
    ctx.schema?.schemas?.success_response?.$defs?.PaneInfo?.properties ?? {},
  );

  const hasErrorState = agentStatusEnum.includes("error");
  const fgProcs = processInfo.foreground_processes ?? [];
  const fgApp = fgProcs[0]?.name ?? fgProcs[0]?.command ?? null;

  const fields = {
    state: {
      available: true,
      source: "PaneInfo.agent_status / AgentInfo.agent_status",
      observed: pane.agent_status ?? null,
      enumValues: agentStatusEnum,
      hasErrorVariant: hasErrorState,
    },
    changedAt: {
      available: false,
      source: "AgentInfo.state_change_seq (monotonic seq only; no wall-clock timestamp)",
      hasStateChangeSeq: agentInfoProps.includes("state_change_seq"),
    },
    activeAt: {
      available: false,
      source: "PaneInfo.revision / AgentInfo.completion_seq (monotonic seq only; no wall-clock timestamp)",
      observedRevision: pane.revision ?? null,
      hasCompletionSeq: agentInfoProps.includes("completion_seq"),
    },
    now: {
      available: false,
      source: "not present in herdr API responses",
    },
    title: {
      available: paneInfoProps.length === 0 || paneInfoProps.includes("terminal_title") || "title" in pane,
      source: "PaneInfo.terminal_title / terminal_title_stripped / title",
      observed: pane.terminal_title_stripped ?? pane.terminal_title ?? pane.title ?? null,
    },
    app: {
      available: procInfo.ok,
      source: "pane process-info -> foreground_processes",
      observed: fgApp,
      processCount: fgProcs.length,
    },
  };

  const ok = paneGet.ok && procInfo.ok && snapRes.ok;

  return opResult("status", {
    status: ok ? "partial" : "error",
    native: true,
    durationMs: performance.now() - start,
    summary: ok
      ? `state/title/app available; missing changedAt/activeAt/now timestamps and "error" state; no-agent get -> ${agentGet.errorCode ?? (agentGet.ok ? "ok" : "error")}`
      : `status inspection failed (paneGet=${paneGet.ok}, procInfo=${procInfo.ok})`,
    details: {
      paneGetOk: paneGet.ok,
      processInfoOk: procInfo.ok,
      snapshotOk: snapRes.ok,
      agentGetOnShellPane: {
        ok: agentGet.ok,
        errorCode: agentGet.errorCode,
        errorMessage: agentGet.errorMessage,
      },
      fields,
    },
    error: ok ? null : paneGet.errorMessage ?? procInfo.errorMessage ?? snapRes.errorMessage,
  });
}

async function probeWatch(ctx) {
  const start = performance.now();
  const hasEventsSubscribe = ctx.schemaMethods.includes("events.subscribe");
  const hasEventsWait = ctx.schemaMethods.includes("events.wait");

  if (!ctx.target.machine) {
    if (!ctx.socketPath) {
      return opResult("watch", {
        status: "partial",
        native: true,
        durationMs: performance.now() - start,
        summary: `Schema has events.subscribe=${hasEventsSubscribe}, events.wait=${hasEventsWait}, but local socket path unavailable`,
        details: { hasEventsSubscribe, hasEventsWait, socketTested: false },
      });
    }

    const triggerLabel = ctx.tracker.label("watch-ev");
    const socketResult = await ctx.socketProbe(
      ctx.socketPath,
      {
        id: "probe-55-sub",
        method: "events.subscribe",
        params: {
          subscriptions: [
            { type: "pane.updated" },
            { type: "tab.renamed" },
            { type: "pane.closed" },
          ],
        },
      },
      {
        timeoutMs: 2500,
        waitForLines: ctx.baseTabId ? 2 : 1,
        onAfterFirstLine: ctx.baseTabId
          ? () => ctx.runner.run(["tab", "rename", ctx.baseTabId, triggerLabel])
          : null,
      },
    );

    const firstType = socketResult.responses?.[0]?.result?.type ?? null;
    const subscribed = firstType === "subscription_started";
    const liveEventReceived = (socketResult.responses?.length ?? 0) >= 2;

    return opResult("watch", {
      status: subscribed ? "works" : "error",
      native: true,
      durationMs: performance.now() - start,
      summary: subscribed
        ? `Local Unix socket events.subscribe works (subscription_started, liveEvent=${liveEventReceived})`
        : `Local socket events.subscribe failed: ${socketResult.error ?? firstType}`,
      details: {
        hasEventsSubscribe,
        hasEventsWait,
        socketTested: true,
        subscribed,
        firstResponseType: firstType,
        liveEventReceived,
      },
      error: subscribed ? null : socketResult.error ?? "subscription did not start",
    });
  }

  // Remote --machine host: CLI only exposes single-shot wait primitives (pane wait-output / agent wait)
  let waitProbeOk = false;
  if (ctx.basePaneId) {
    const tok = makeToken(ctx, "wat");
    await ctx.runner.run(["pane", "run", ctx.basePaneId, ctx.dialect.ready(tok)]);
    const w = await ctx.runner.run(
      [
        "pane",
        "wait-output",
        ctx.basePaneId,
        "--match",
        `P55RDY_${tok}`,
        "--source",
        "recent-unwrapped",
        "--timeout",
        String(ctx.waitTimeoutMs),
      ],
      { timeoutMs: ctx.waitTimeoutMs + 5000 },
    );
    waitProbeOk = w.ok;
  }

  return opResult("watch", {
    status: waitProbeOk || hasEventsSubscribe ? "partial" : "error",
    native: true,
    durationMs: performance.now() - start,
    summary: `Schema has events.subscribe=${hasEventsSubscribe}/events.wait=${hasEventsWait}, but CLI over --machine only exposes single-shot pane wait-output/agent wait (waitOk=${waitProbeOk})`,
    details: {
      hasEventsSubscribe,
      hasEventsWait,
      remoteCliContinuousStream: false,
      singleShotWaitOk: waitProbeOk,
    },
  });
}

async function probeAlive(ctx) {
  const start = performance.now();
  if (!ctx.basePaneId) {
    return opResult("alive", {
      status: "skipped",
      native: true,
      durationMs: performance.now() - start,
      summary: "Skipped: no base probe pane available",
    });
  }

  const splitRes = await splitPaneWithCwdFallback(ctx, ctx.basePaneId, {
    direction: "down",
    cwd: ctx.defaultCwd,
    focus: false,
  });
  if (!splitRes.ok) {
    return opResult("alive", {
      status: "error",
      native: true,
      durationMs: performance.now() - start,
      summary: `Could not create disposable pane: ${splitRes.errorMessage}`,
      error: splitRes.errorMessage,
    });
  }

  const paneId = splitRes.json?.result?.pane?.pane_id;
  const whileOpen = await ctx.runner.run(["pane", "get", paneId]);
  const closeRes = await ctx.runner.run(["pane", "close", paneId]);
  if (closeRes.ok) ctx.tracker.untrackPane(paneId);
  const afterClose = await ctx.runner.run(["pane", "get", paneId]);

  const ok = whileOpen.ok && closeRes.ok && !afterClose.ok && isNotFoundError(afterClose);

  return opResult("alive", {
    status: ok ? "works" : "error",
    native: true,
    durationMs: performance.now() - start,
    summary: ok
      ? `pane get succeeds while open and returns ${afterClose.errorCode ?? "not_found"} after close`
      : `alive check failed (open=${whileOpen.ok}, close=${closeRes.ok}, afterCloseOk=${afterClose.ok})`,
    details: {
      whileOpenOk: whileOpen.ok,
      closeOk: closeRes.ok,
      afterCloseOk: afterClose.ok,
      afterCloseErrorCode: afterClose.errorCode,
    },
    error: ok ? null : whileOpen.errorMessage ?? closeRes.errorMessage,
  });
}

async function probeRename(ctx) {
  const start = performance.now();
  if (!ctx.baseWorkspaceId || !ctx.baseTabId || !ctx.basePaneId) {
    return opResult("rename", {
      status: "skipped",
      native: true,
      durationMs: performance.now() - start,
      summary: "Skipped: no probe-owned workspace/tab/pane available",
    });
  }

  const wsNew = ctx.tracker.label("ws-ren");
  const tabNew = ctx.tracker.label("tab-ren");
  const paneNew = ctx.tracker.label("pane-ren");

  const wsRen = await ctx.runner.run(["workspace", "rename", ctx.baseWorkspaceId, wsNew]);
  const tabRen = await ctx.runner.run(["tab", "rename", ctx.baseTabId, tabNew]);
  const paneRen = await ctx.runner.run(["pane", "rename", ctx.basePaneId, paneNew]);

  const wsGet = await ctx.runner.run(["workspace", "get", ctx.baseWorkspaceId]);
  const tabGet = await ctx.runner.run(["tab", "get", ctx.baseTabId]);
  const paneGet = await ctx.runner.run(["pane", "get", ctx.basePaneId]);
  const wsList = await ctx.runner.run(["workspace", "list"]);

  const wsVerified =
    wsRen.ok &&
    wsGet.json?.result?.workspace?.label === wsNew &&
    (wsList.json?.result?.workspaces ?? []).some((w) => w.workspace_id === ctx.baseWorkspaceId && w.label === wsNew);
  const tabVerified = tabRen.ok && tabGet.json?.result?.tab?.label === tabNew;
  const paneVerified = paneRen.ok && paneGet.json?.result?.pane?.label === paneNew;

  if (wsVerified) ctx.baseWorkspaceLabel = wsNew;
  if (tabVerified) ctx.baseTabLabel = tabNew;

  const ok = wsVerified && tabVerified && paneVerified;

  return opResult("rename", {
    status: ok ? "works" : "error",
    native: true,
    durationMs: performance.now() - start,
    summary: ok
      ? "workspace, tab, and pane rename verified in get/list"
      : `Rename mismatch (ws=${wsVerified}, tab=${tabVerified}, pane=${paneVerified})`,
    details: {
      workspaceOk: wsVerified,
      tabOk: tabVerified,
      paneOk: paneVerified,
    },
    error: ok ? null : wsRen.errorMessage ?? tabRen.errorMessage ?? paneRen.errorMessage,
  });
}

async function probeFocus(ctx) {
  const start = performance.now();
  if (!ctx.baseWorkspaceId || !ctx.baseTabId || !ctx.basePaneId) {
    return opResult("focus", {
      status: "skipped",
      native: true,
      durationMs: performance.now() - start,
      summary: "Skipped: no probe-owned objects available",
    });
  }

  let wsFocusOk = false;
  let tabFocusOk = false;
  let cliPaneFocusByIdAccepted = false;
  let cliPaneFocusError = null;

  try {
    const wsFocusRes = await ctx.runner.run(["workspace", "focus", ctx.baseWorkspaceId]);
    const snap1 = await ctx.runner.run(["api", "snapshot"]);
    wsFocusOk = wsFocusRes.ok && snap1.json?.result?.snapshot?.focused_workspace_id === ctx.baseWorkspaceId;

    const targetTab = ctx.windowTabId ?? ctx.baseTabId;
    const tabFocusRes = await ctx.runner.run(["tab", "focus", targetTab]);
    const snap2 = await ctx.runner.run(["api", "snapshot"]);
    tabFocusOk = tabFocusRes.ok && snap2.json?.result?.snapshot?.focused_tab_id === targetTab;

    // CLI pane focus is directional only; test passing a pane ID to observe exact CLI behavior
    const paneFocusRes = await ctx.runner.run(["pane", "focus", ctx.basePaneId]);
    cliPaneFocusByIdAccepted = paneFocusRes.ok;
    cliPaneFocusError = paneFocusRes.errorMessage;
  } finally {
    await restorePriorFocus(ctx);
  }

  const rpcHasPaneFocus = ctx.schemaMethods.includes("pane.focus");
  const ok = wsFocusOk && tabFocusOk;

  return opResult("focus", {
    status: ok ? (cliPaneFocusByIdAccepted ? "works" : "partial") : "error",
    native: true,
    durationMs: performance.now() - start,
    summary: ok
      ? `workspace/tab focus works (prior focus restored); CLI pane focus is directional-only (pane.focus RPC=${rpcHasPaneFocus}, agent focus accepts pane ID)`
      : `Focus failed (ws=${wsFocusOk}, tab=${tabFocusOk})`,
    details: {
      workspaceFocusOk: wsFocusOk,
      tabFocusOk: tabFocusOk,
      cliPaneFocusByIdAccepted,
      cliPaneFocusError,
      rpcPaneFocusInSchema: rpcHasPaneFocus,
      priorFocusRestored: true,
    },
    error: ok ? null : "workspace or tab focus verification failed",
  });
}

async function probeClose(ctx) {
  const start = performance.now();

  const wsRes = await createWorkspaceWithCwdFallback(ctx, {
    label: ctx.tracker.label("close-ws"),
    cwd: ctx.defaultCwd,
    focus: false,
  });
  if (!wsRes.ok) {
    return opResult("close", {
      status: "error",
      native: true,
      durationMs: performance.now() - start,
      summary: `Could not create disposable workspace for close: ${wsRes.errorMessage}`,
      error: wsRes.errorMessage,
    });
  }

  const wsId = wsRes.json?.result?.workspace?.workspace_id;
  const tabRes = await createTabWithCwdFallback(ctx, {
    workspaceId: wsId,
    label: ctx.tracker.label("close-tab"),
    cwd: ctx.defaultCwd,
    focus: false,
  });
  const tabId = tabRes.json?.result?.tab?.tab_id;
  const tabPaneId = tabRes.json?.result?.root_pane?.pane_id;

  const splitRes = tabPaneId
    ? await splitPaneWithCwdFallback(ctx, tabPaneId, {
        direction: "right",
        cwd: ctx.defaultCwd,
        focus: false,
      })
    : { ok: false };
  const splitPaneId = splitRes.json?.result?.pane?.pane_id;

  let paneClosedGone = false;
  if (splitPaneId) {
    const r = await ctx.runner.run(["pane", "close", splitPaneId]);
    if (r.ok) ctx.tracker.untrackPane(splitPaneId);
    const list = await ctx.runner.run(["pane", "list", "--workspace", wsId]);
    paneClosedGone = r.ok && list.ok && !(list.json?.result?.panes ?? []).some((p) => p.pane_id === splitPaneId);
  }

  let tabClosedGone = false;
  if (tabId) {
    const r = await ctx.runner.run(["tab", "close", tabId]);
    if (r.ok) {
      ctx.tracker.untrackTab(tabId);
      if (tabPaneId) ctx.tracker.untrackPane(tabPaneId);
    }
    const list = await ctx.runner.run(["tab", "list", "--workspace", wsId]);
    tabClosedGone = r.ok && list.ok && !(list.json?.result?.tabs ?? []).some((t) => t.tab_id === tabId);
  }

  const wsCloseRes = await ctx.runner.run(["workspace", "close", wsId]);
  if (wsCloseRes.ok) {
    ctx.tracker.untrackWorkspace(wsId);
    ctx.tracker.untrackTab(wsRes.json?.result?.tab?.tab_id);
    ctx.tracker.untrackPane(wsRes.json?.result?.root_pane?.pane_id);
  }
  const wsList = await ctx.runner.run(["workspace", "list"]);
  const wsClosedGone =
    wsCloseRes.ok &&
    wsList.ok &&
    !(wsList.json?.result?.workspaces ?? []).some((w) => w.workspace_id === wsId);

  const ok = paneClosedGone && tabClosedGone && wsClosedGone;

  return opResult("close", {
    status: ok ? "works" : "error",
    native: true,
    durationMs: performance.now() - start,
    summary: ok
      ? "pane close, tab close, and workspace close verified absent from list"
      : `Close verification failed (pane=${paneClosedGone}, tab=${tabClosedGone}, ws=${wsClosedGone})`,
    details: {
      paneClosedGone,
      tabClosedGone,
      wsClosedGone,
    },
    error: ok ? null : wsCloseRes.errorMessage ?? "object remained listed after close",
  });
}

async function probeIsCurrent(ctx) {
  const start = performance.now();
  if (!ctx.basePaneId) {
    return opResult("isCurrent", {
      status: "skipped",
      native: true,
      durationMs: performance.now() - start,
      summary: "Skipped: no base probe pane available",
    });
  }

  const tok = makeToken(ctx, "cur");
  const marker = `P55CUR_${tok}|`;
  await ctx.runner.run(["pane", "run", ctx.basePaneId, ctx.dialect.isCurrent(tok)]);
  const waitRes = await ctx.runner.run(
    [
      "pane",
      "wait-output",
      ctx.basePaneId,
      "--match",
      marker,
      "--source",
      "recent-unwrapped",
      "--lines",
      "80",
      "--timeout",
      String(ctx.waitTimeoutMs),
    ],
    { timeoutMs: ctx.waitTimeoutMs + 5000 },
  );
  const readRes = await ctx.runner.run([
    "pane",
    "read",
    ctx.basePaneId,
    "--source",
    "recent-unwrapped",
    "--lines",
    "80",
  ]);
  const text = extractPaneReadText(readRes);
  const line = text
    .split(/\r?\n/)
    .find((l) => l.includes(marker));

  const parsed = {};
  if (line) {
    const after = line.slice(line.indexOf(marker) + marker.length);
    const curIdx = after.indexOf("|CUR=");
    const head = curIdx >= 0 ? after.slice(0, curIdx) : after;
    if (curIdx >= 0) parsed.CUR = after.slice(curIdx + 5);
    for (const part of head.split("|")) {
      const eq = part.indexOf("=");
      if (eq > 0) parsed[part.slice(0, eq)] = part.slice(eq + 1);
    }
  }

  const envMatch = parsed.ENV === "1";
  const wsMatch = parsed.WS === ctx.baseWorkspaceId;
  const tabMatch = parsed.TAB === ctx.baseTabId;
  const paneMatch = parsed.PANE === ctx.basePaneId;
  const herdrOnPath = parsed.HAS === "1";
  const currentJson = herdrOnPath ? tryParseJson(parsed.CUR ?? "") : null;
  const paneCurrentMatch =
    currentJson?.result?.pane?.pane_id === ctx.basePaneId ||
    Boolean(herdrOnPath && parsed.CUR?.includes(`"pane_id":"${ctx.basePaneId}"`));

  const ok = waitRes.ok && envMatch && wsMatch && tabMatch && paneMatch;

  return opResult("isCurrent", {
    status: ok ? "works" : "error",
    native: true,
    durationMs: performance.now() - start,
    summary: ok
      ? `HERDR_ENV=1 and HERDR_{WORKSPACE,TAB,PANE}_ID match; herdr on PATH=${herdrOnPath} (pane current match=${paneCurrentMatch})`
      : `HERDR_* env mismatch (env=${envMatch}, ws=${wsMatch}, tab=${tabMatch}, pane=${paneMatch})`,
    details: {
      herdrEnv: parsed.ENV ?? null,
      workspaceIdMatches: wsMatch,
      tabIdMatches: tabMatch,
      paneIdMatches: paneMatch,
      herdrOnPath,
      paneCurrentMatch,
    },
    error: ok ? null : waitRes.errorMessage ?? "HERDR_* env vars did not match pane",
  });
}

async function probeSplit(ctx) {
  const start = performance.now();
  if (!ctx.basePaneId) {
    return opResult("split", {
      status: "skipped",
      native: true,
      durationMs: performance.now() - start,
      summary: "Skipped: no base probe pane available",
    });
  }

  const rightRes = await splitPaneWithCwdFallback(ctx, ctx.basePaneId, {
    direction: "right",
    ratio: 0.5,
    cwd: ctx.defaultCwd,
    env: { PROBE_55_SPLIT: "1" },
    focus: false,
  });
  const rightPaneId = rightRes.json?.result?.pane?.pane_id ?? null;

  let rightCaptureOk = false;
  let rightCloseOk = false;
  if (rightPaneId) {
    try {
      await waitForShellReady(ctx, rightPaneId);
      const tok = makeToken(ctx, "spl");
      await ctx.runner.run(["pane", "run", rightPaneId, ctx.dialect.splitEnv(tok)]);
      const waitRes = await ctx.runner.run(
        [
          "pane",
          "wait-output",
          rightPaneId,
          "--match",
          `P55SPL_${tok}:1`,
          "--source",
          "recent-unwrapped",
          "--lines",
          "50",
          "--timeout",
          String(ctx.waitTimeoutMs),
        ],
        { timeoutMs: ctx.waitTimeoutMs + 5000 },
      );
      const readRes = await ctx.runner.run([
        "pane",
        "read",
        rightPaneId,
        "--source",
        "recent-unwrapped",
        "--lines",
        "50",
      ]);
      rightCaptureOk = waitRes.ok && extractPaneReadText(readRes).includes(`P55SPL_${tok}:1`);
    } finally {
      const c = await ctx.runner.run(["pane", "close", rightPaneId]);
      rightCloseOk = c.ok;
      if (c.ok) ctx.tracker.untrackPane(rightPaneId);
    }
  }

  const downRes = await splitPaneWithCwdFallback(ctx, ctx.basePaneId, {
    direction: "down",
    cwd: ctx.defaultCwd,
    focus: false,
  });
  const downPaneId = downRes.json?.result?.pane?.pane_id ?? null;
  let downCloseOk = false;
  if (downPaneId) {
    const c = await ctx.runner.run(["pane", "close", downPaneId]);
    downCloseOk = c.ok;
    if (c.ok) ctx.tracker.untrackPane(downPaneId);
  }

  const ok = rightRes.ok && rightCaptureOk && rightCloseOk && downRes.ok && downCloseOk;

  return opResult("split", {
    status: ok ? "works" : "error",
    native: true,
    durationMs: performance.now() - start,
    summary: ok
      ? "pane split right (--ratio 0.5, --env, capture, close) and split down verified"
      : `split failed (right=${rightRes.ok}, envCapture=${rightCaptureOk}, down=${downRes.ok})`,
    details: {
      rightSplitOk: rightRes.ok,
      rightEnvCaptured: rightCaptureOk,
      rightClosed: rightCloseOk,
      downSplitOk: downRes.ok,
      downClosed: downCloseOk,
    },
    error: ok ? null : rightRes.errorMessage ?? downRes.errorMessage,
  });
}

async function probeAdopt(ctx) {
  const start = performance.now();
  const wsTarget = ctx.existingWorkspace?.workspace_id ?? null;
  const paneTarget = ctx.existingPane?.pane_id ?? null;

  if (!wsTarget && !paneTarget) {
    const fallbackWs = ctx.baseWorkspaceId ? await ctx.runner.run(["workspace", "get", ctx.baseWorkspaceId]) : null;
    const fallbackPane = ctx.basePaneId ? await ctx.runner.run(["pane", "get", ctx.basePaneId]) : null;
    const ok = Boolean(fallbackWs?.ok && fallbackPane?.ok);
    return opResult("adopt", {
      status: ok ? "works" : "error",
      native: true,
      durationMs: performance.now() - start,
      summary: ok
        ? "No pre-existing workspaces in session; verified workspace/pane get lookup by native ID"
        : "No pre-existing workspaces and fallback lookup failed",
      details: {
        preExistingFound: false,
        fallbackLookupOk: ok,
      },
    });
  }

  const wsGet = wsTarget ? await ctx.runner.run(["workspace", "get", wsTarget]) : null;
  const paneGet = paneTarget ? await ctx.runner.run(["pane", "get", paneTarget]) : null;
  const wsOk = !wsTarget || (wsGet.ok && wsGet.json?.result?.workspace?.workspace_id === wsTarget);
  const paneOk = !paneTarget || (paneGet.ok && paneGet.json?.result?.pane?.pane_id === paneTarget);
  const ok = wsOk && paneOk;

  return opResult("adopt", {
    status: ok ? "works" : "error",
    native: true,
    durationMs: performance.now() - start,
    summary: ok
      ? "Read-only workspace/pane get resolved pre-existing native IDs without mutation"
      : `adopt lookup failed (wsOk=${wsOk}, paneOk=${paneOk})`,
    details: {
      preExistingFound: true,
      workspaceLookupOk: wsOk,
      paneLookupOk: paneOk,
    },
    error: ok ? null : wsGet?.errorMessage ?? paneGet?.errorMessage,
  });
}

async function probeFind(ctx) {
  const start = performance.now();
  const wsListRes = await ctx.runner.run(["workspace", "list"]);
  const tabListRes = await ctx.runner.run(["tab", "list"]);

  const workspaces = wsListRes.json?.result?.workspaces ?? [];
  const tabs = tabListRes.json?.result?.tabs ?? [];

  const ownWsMatch = ctx.baseWorkspaceLabel
    ? workspaces.find((w) => w.label === ctx.baseWorkspaceLabel && w.workspace_id === ctx.baseWorkspaceId)
    : null;
  const ownTabLabel = ctx.baseTabLabel ?? ctx.windowTabLabel;
  const ownTabMatch = ownTabLabel ? tabs.find((t) => t.label === ownTabLabel) : null;

  const existingWsLabel = ctx.existingWorkspace?.label ?? null;
  const existingWsMatch = existingWsLabel
    ? workspaces.find((w) => w.label === existingWsLabel && w.workspace_id === ctx.existingWorkspace.workspace_id)
    : null;
  const existingTabLabel = ctx.existingTab?.label ?? null;
  const existingTabMatch = existingTabLabel
    ? tabs.find((t) => t.label === existingTabLabel && t.tab_id === ctx.existingTab.tab_id)
    : null;

  const ok =
    wsListRes.ok &&
    tabListRes.ok &&
    Boolean(ownWsMatch) &&
    Boolean(ownTabMatch) &&
    (!existingWsLabel || Boolean(existingWsMatch)) &&
    (!existingTabLabel || Boolean(existingTabMatch));

  return opResult("find", {
    status: ok ? "works" : "error",
    native: true,
    durationMs: performance.now() - start,
    summary: ok
      ? `Exact-label search via workspace/tab list matched probe-owned & pre-existing (${Boolean(existingWsMatch || existingTabMatch)}) objects`
      : `find failed (ownWs=${Boolean(ownWsMatch)}, ownTab=${Boolean(ownTabMatch)}, existingWs=${Boolean(existingWsMatch)})`,
    details: {
      ownWorkspaceFound: Boolean(ownWsMatch),
      ownTabFound: Boolean(ownTabMatch),
      preExistingWorkspaceChecked: Boolean(existingWsLabel),
      preExistingWorkspaceFound: Boolean(existingWsMatch),
      preExistingTabChecked: Boolean(existingTabLabel),
      preExistingTabFound: Boolean(existingTabMatch),
      nativeFindRpc: ctx.schemaMethods.some((m) => m.includes("find")),
    },
    error: ok ? null : wsListRes.errorMessage ?? tabListRes.errorMessage,
  });
}

async function probeEpoch(ctx) {
  const start = performance.now();
  const snapRes = await ctx.runner.run(["api", "snapshot"]);
  const snapshot = snapRes.json?.result?.snapshot ?? {};

  let pong = null;
  if (!ctx.target.machine && ctx.socketPath) {
    const pingRes = await ctx.socketProbe(
      ctx.socketPath,
      { id: "probe-55-ping", method: "ping", params: {} },
      { timeoutMs: 2500, waitForLines: 1 },
    );
    pong = pingRes.responses?.[0]?.result ?? null;
  }

  const found = [
    ...findEpochFields(snapshot, "snapshot"),
    ...findEpochFields(ctx.serverMeta ?? {}, "status"),
    ...findEpochFields(pong ?? {}, "pong"),
  ];

  const hasEpoch = found.length > 0;

  return opResult("epoch", {
    status: hasEpoch ? "works" : "not_possible",
    native: hasEpoch,
    durationMs: performance.now() - start,
    summary: hasEpoch
      ? `Found epoch field(s): ${found.map((f) => f.path).join(", ")}`
      : "No server boot ID, epoch, or start timestamp in snapshot, status, or ping/pong",
    details: {
      epochFields: found,
      inspectedSnapshotKeys: Object.keys(snapshot),
      inspectedStatusKeys: Object.keys(ctx.serverMeta?.server ?? ctx.serverMeta ?? {}),
      inspectedPongKeys: Object.keys(pong ?? {}),
    },
  });
}

async function probeToolchain(ctx) {
  const tools = {
    git: { present: false, version: null },
    gh: { present: false, version: null },
    node: { present: false, version: null },
  };
  if (!ctx.basePaneId) return tools;

  const tok = makeToken(ctx, "tc");
  await ctx.runner.run(["pane", "run", ctx.basePaneId, ctx.dialect.toolchain(tok)]);
  const waitRes = await ctx.runner.run(
    [
      "pane",
      "wait-output",
      ctx.basePaneId,
      "--match",
      `P55TCD_${tok}`,
      "--source",
      "recent-unwrapped",
      "--lines",
      "80",
      "--timeout",
      String(ctx.waitTimeoutMs),
    ],
    { timeoutMs: ctx.waitTimeoutMs + 5000 },
  );
  if (!waitRes.ok) return tools;

  const readRes = await ctx.runner.run([
    "pane",
    "read",
    ctx.basePaneId,
    "--source",
    "recent-unwrapped",
    "--lines",
    "80",
  ]);
  const text = extractPaneReadText(readRes);
  const prefix = `P55TC_${tok}:`;

  for (const line of text.split(/\r?\n/)) {
    const idx = line.indexOf(prefix);
    if (idx < 0) continue;
    const rest = line.slice(idx + prefix.length);
    const firstColon = rest.indexOf(":");
    const secondColon = firstColon >= 0 ? rest.indexOf(":", firstColon + 1) : -1;
    if (firstColon < 0 || secondColon < 0) continue;
    const name = rest.slice(0, firstColon);
    const flag = rest.slice(firstColon + 1, secondColon);
    const version = rest.slice(secondColon + 1).trim();
    if (name in tools) {
      tools[name] = {
        present: flag === "1",
        version: flag === "1" ? version : null,
      };
    }
  }
  return tools;
}

const PROBE_HANDLERS = Object.freeze({
  available: probeAvailable,
  open: probeOpen,
  exec: probeExec,
  put: probePut,
  send: probeSend,
  keys: probeKeys,
  capture: probeCapture,
  status: probeStatus,
  watch: probeWatch,
  alive: probeAlive,
  rename: probeRename,
  focus: probeFocus,
  close: probeClose,
  isCurrent: probeIsCurrent,
  split: probeSplit,
  adopt: probeAdopt,
  find: probeFind,
  epoch: probeEpoch,
});

const PROBE_EXECUTION_ORDER = Object.freeze([
  "available",
  "open",
  ...OPERATIONS.map((op) => op.id).filter((id) => id !== "available" && id !== "open"),
]);

function emptyToolchain() {
  return {
    git: { present: false, version: null },
    gh: { present: false, version: null },
    node: { present: false, version: null },
  };
}

export async function probeHost(target, opts = {}) {
  const hostStart = performance.now();
  const basePrefix = opts.prefix ?? DEFAULT_PREFIX;
  const runSuffix = opts.runSuffix ?? Math.random().toString(36).slice(2, 6);
  const runner =
    opts.runner ??
    createHerdrRunner({
      execFile: opts.execFile,
      machine: target.machine ?? null,
      session: target.machine ? null : opts.session ?? null,
      timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    });

  const tracker = new SessionTracker(basePrefix, runSuffix);
  const ctx = {
    target,
    runner,
    tracker,
    runSuffix,
    seq: 0,
    dialect: dialectForOs(target.os),
    defaultCwd: target.machine ? target.projects ?? null : tmpdir(),
    reachable: false,
    schema: null,
    schemaMethods: [],
    initialSnapshot: null,
    priorFocus: null,
    existingWorkspace: null,
    existingTab: null,
    existingPane: null,
    serverMeta: null,
    socketPath: null,
    version: null,
    protocol: null,
    baseWorkspaceId: null,
    baseWorkspaceLabel: null,
    baseTabId: null,
    baseTabLabel: null,
    basePaneId: null,
    windowTabId: null,
    windowTabLabel: null,
    windowPaneId: null,
    settleMs: opts.settleMs ?? (target.os === "windows" ? 500 : 250),
    waitTimeoutMs: opts.waitTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS,
    socketProbe: opts.socketProbe ?? callHerdrSocket,
  };

  const resultsByOp = new Map();
  let toolchain = emptyToolchain();
  let cleanup = {
    ok: true,
    prefix: tracker.runPrefix,
    closed: { panes: 0, tabs: 0, workspaces: 0, tempFiles: 0 },
    leaked: { workspaces: [], tabs: [], panes: [], tempFiles: [] },
    closeErrors: [],
    listErrors: [],
  };

  try {
    for (const opId of PROBE_EXECUTION_ORDER) {
      if (opId !== "available" && !ctx.reachable) {
        resultsByOp.set(
          opId,
          opResult(opId, {
            status: "skipped",
            native: opId !== "exec" && opId !== "put" && opId !== "epoch",
            durationMs: 0,
            summary: "Skipped: host unreachable",
          }),
        );
        continue;
      }
      try {
        const res = await PROBE_HANDLERS[opId](ctx);
        resultsByOp.set(opId, res);
      } catch (err) {
        resultsByOp.set(
          opId,
          opResult(opId, {
            status: "error",
            native: false,
            durationMs: 0,
            summary: `Unhandled probe error: ${err?.message ?? String(err)}`,
            error: err?.message ?? String(err),
          }),
        );
      }
    }

    if (ctx.reachable && ctx.basePaneId) {
      toolchain = await probeToolchain(ctx).catch(() => emptyToolchain());
    }
  } finally {
    if (ctx.reachable) {
      await restorePriorFocus(ctx).catch(() => {});
      cleanup = await tracker.cleanupAndVerify(runner, target.os);
    }
  }

  const orderedOps = OPERATIONS.map(
    (op) =>
      resultsByOp.get(op.id) ??
      opResult(op.id, {
        status: "skipped",
        native: true,
        durationMs: 0,
        summary: "Skipped",
      }),
  );

  const report = {
    role: target.role,
    os: target.os,
    reachable: ctx.reachable,
    version: ctx.version,
    protocol: ctx.protocol,
    durationMs: Math.round((performance.now() - hostStart) * 10) / 10,
    toolchain,
    cleanup,
    operations: Object.fromEntries(orderedOps.map((r) => [r.operation, r])),
  };

  return sanitizeDeep(report, opts.secrets ?? {});
}

function mdCell(value) {
  return String(value ?? "")
    .replace(/\r?\n/g, " ")
    .replace(/\|/g, "\\|")
    .trim();
}

export function formatJson(report) {
  return `${JSON.stringify(report, null, 2)}\n`;
}

export function formatMarkdown(report) {
  const hosts = report.hosts ?? [];
  const lines = [];

  lines.push("# Herdr LaneDriver Probe Matrix");
  lines.push("");
  lines.push(`- Generated: \`${report.generatedAt}\``);
  lines.push(`- Prefix: \`${report.prefix}\``);
  lines.push(`- Hosts probed: ${hosts.length}`);
  lines.push("");

  lines.push("## Host Summary");
  lines.push("");
  lines.push("| Host | OS | Reachable | Version / Protocol | Toolchain (`git`, `gh`, `node`) | Cleanup |");
  lines.push("| --- | --- | --- | --- | --- | --- |");
  for (const h of hosts) {
    const ver = h.reachable ? `v${h.version ?? "?"} / p${h.protocol ?? "?"}` : "unreachable";
    const tc = ["git", "gh", "node"]
      .map((t) => {
        const entry = h.toolchain?.[t];
        return entry?.present ? `${t}: yes` : `${t}: no`;
      })
      .join(", ");
    const cleanText = h.cleanup?.ok ? "PASS" : "FAIL (leaked)";
    lines.push(
      `| ${mdCell(h.role)} | ${mdCell(h.os)} | ${h.reachable ? "yes" : "no"} | ${mdCell(ver)} | ${mdCell(tc)} | ${cleanText} |`,
    );
  }
  lines.push("");

  lines.push("## LaneDriver Operation Matrix");
  lines.push("");
  lines.push(`| Operation | ${hosts.map((h) => mdCell(h.role)).join(" | ")} |`);
  lines.push(`| --- | ${hosts.map(() => "---").join(" | ")} |`);
  for (const op of OPERATIONS) {
    const cells = hosts.map((h) => {
      const r = h.operations?.[op.id];
      if (!r) return "skipped";
      const tag = r.status;
      return mdCell(`${tag} (${r.durationMs}ms)`);
    });
    lines.push(`| \`${op.id}\` | ${cells.join(" | ")} |`);
  }
  lines.push("");

  lines.push("## Per-Host Details");
  lines.push("");
  for (const h of hosts) {
    lines.push(`### ${mdCell(h.role)} (${mdCell(h.os)})`);
    lines.push("");
    lines.push("| Operation | Status | Native | Duration (ms) | Summary |");
    lines.push("| --- | --- | --- | --- | --- |");
    for (const op of OPERATIONS) {
      const r = h.operations?.[op.id];
      if (!r) continue;
      lines.push(
        `| \`${op.id}\` | ${mdCell(r.status)} | ${r.native ? "yes" : "no"} | ${r.durationMs} | ${mdCell(r.summary)} |`,
      );
    }
    lines.push("");

    const tcLines = ["git", "gh", "node"].map((t) => {
      const entry = h.toolchain?.[t];
      return entry?.present ? `${t}: \`${mdCell(entry.version ?? "present")}\`` : `${t}: missing`;
    });
    lines.push(`- Toolchain: ${tcLines.join(" | ")}`);
    lines.push(
      `- Cleanup: ${h.cleanup?.ok ? "PASS" : "FAIL"} (prefix \`${mdCell(h.cleanup?.prefix ?? report.prefix)}\`, leaked ws=${h.cleanup?.leaked?.workspaces?.length ?? 0}, tab=${h.cleanup?.leaked?.tabs?.length ?? 0}, pane=${h.cleanup?.leaked?.panes?.length ?? 0}, tmp=${h.cleanup?.leaked?.tempFiles?.length ?? 0})`,
    );
    lines.push("");
  }

  return `${lines.join("\n")}\n`;
}

function createMockHerdrHarness({ osName = "linux", unreachable = false, leakWorkspace = false, socketPath = "/tmp/fake-herdr.sock" } = {}) {
  let idSeq = 10;
  const workspaces = new Map([
    ["w1", { workspace_id: "w1", label: "existing-work", focused: true, active_tab_id: "w1:t1" }],
  ]);
  const tabs = new Map([
    ["w1:t1", { tab_id: "w1:t1", workspace_id: "w1", label: "existing-tab", focused: true }],
  ]);
  const panes = new Map([
    [
      "w1:p1",
      {
        pane_id: "w1:p1",
        workspace_id: "w1",
        tab_id: "w1:t1",
        label: "existing-pane",
        title: "shell",
        terminal_title: "shell",
        terminal_title_stripped: "shell",
        agent_status: "unknown",
        revision: 1,
        focused: true,
        env: {},
        output: "",
      },
    ],
  ]);

  let focusedWorkspaceId = "w1";
  let focusedTabId = "w1:t1";
  let focusedPaneId = "w1:p1";

  const mockSchema = {
    protocol: 22,
    schema_version: 1,
    schemas: {
      request: {
        oneOf: [
          { properties: { method: { const: "ping" }, params: { $ref: "#/schemas/request/$defs/PingParams" } } },
          { properties: { method: { const: "events.subscribe" }, params: { $ref: "#/schemas/request/$defs/EventsSubscribeParams" } } },
          { properties: { method: { const: "events.wait" }, params: { $ref: "#/schemas/request/$defs/EventsWaitParams" } } },
          { properties: { method: { const: "workspace.create" }, params: { $ref: "#/schemas/request/$defs/WorkspaceCreateParams" } } },
          { properties: { method: { const: "tab.create" }, params: { $ref: "#/schemas/request/$defs/TabCreateParams" } } },
          { properties: { method: { const: "pane.split" }, params: { $ref: "#/schemas/request/$defs/PaneSplitParams" } } },
          { properties: { method: { const: "pane.send_text" }, params: { $ref: "#/schemas/request/$defs/PaneSendTextParams" } } },
          { properties: { method: { const: "pane.focus" }, params: { $ref: "#/schemas/request/$defs/PaneTarget" } } },
          { properties: { method: { const: "agent.prompt" }, params: { $ref: "#/schemas/request/$defs/AgentPromptParams" } } },
        ],
        $defs: {
          WorkspaceCreateParams: { properties: { cwd: {}, env: {}, focus: {}, label: {} } },
          TabCreateParams: { properties: { cwd: {}, env: {}, focus: {}, label: {}, workspace_id: {} } },
          PaneSplitParams: { properties: { cwd: {}, direction: {}, env: {}, focus: {}, ratio: {}, target_pane_id: {} } },
          PaneSendTextParams: { properties: { pane_id: {}, text: {} } },
          AgentPromptParams: { properties: { target: {}, text: {}, wait: {} } },
          PaneTarget: { properties: { pane_id: {} } },
        },
      },
      success_response: {
        $defs: {
          AgentStatus: { enum: ["idle", "working", "blocked", "done", "unknown"] },
          AgentInfo: { properties: { agent_status: {}, state_change_seq: {}, completion_seq: {}, revision: {} } },
          PaneInfo: { properties: { pane_id: {}, terminal_title: {}, terminal_title_stripped: {}, title: {}, revision: {}, agent_status: {} } },
        },
      },
    },
  };

  function okJson(result) {
    return { exitCode: 0, stdout: JSON.stringify({ id: "mock", result }), stderr: "" };
  }

  function errJson(code, message) {
    return { exitCode: 1, stdout: "", stderr: JSON.stringify({ id: "mock", error: { code, message } }) };
  }

  function simulateShell(pane, text) {
    let m = text.match(/P55RDY_'\s*(?:\+\s*)?'([^']+)'/);
    if (m) pane.output += `P55RDY_${m[1]}\n`;

    m = text.match(/P55S_".*?\s'([^']+)'\s'([^']+)'/);
    if (m) {
      const [, tok, argVal] = m;
      pane.output += `P55S_${tok}\nARG=${argVal} ENV=${pane.env.PROBE_55_VAR ?? ""}\nP55E_${tok}:42\n`;
    }
    m = text.match(/P55S_' \+ '([^']+)'\); Write-Output \('ARG=([^ ]+) ENV='/);
    if (m) {
      const [, tok, argVal] = m;
      pane.output += `P55S_${tok}\nARG=${argVal} ENV=${pane.env.PROBE_55_VAR ?? ""}\nP55E_${tok}:42\n`;
    }

    m = text.match(/FromBase64String\('([^']+)'\)|printf '%s' '([^']+)' \| base64/);
    const putTok = text.match(/P55PUT_'\s*(?:\+\s*)?'([^']+)'/);
    if (m && putTok) {
      const b64 = m[1] || m[2];
      pane.output += `P55PUT_${putTok[1]}:${b64}:gone\n`;
    }

    m = text.match(/P55SND_'\s*(?:\+\s*)?'([^']+)'/);
    if (m) pane.output += `P55SND_${m[1]}\n`;

    m = text.match(/P55ML1_'\s*(?:\+\s*)?'([^']+)'/);
    if (m) pane.output += `P55ML1_${m[1]}\nP55ML2_${m[1]}\n`;

    m = text.match(/P55SLP_'\s*(?:\+\s*)?'([^']+)'/);
    if (m) pane.output += `P55SLP_${m[1]}\n`;
    m = text.match(/P55INT_'\s*(?:\+\s*)?'([^']+)'/);
    if (m) pane.output += `P55INT_${m[1]}\n`;

    m = text.match(/P55CAP_'\s*(?:\+\s*)?'([^']+)'/);
    if (m) pane.output += `\x1b[32mP55CAP_${m[1]}\x1b[0m\n`;

    m = text.match(/P55CUR_'\s*(?:\+\s*)?'([^']+)'/);
    if (m) {
      const curPayload = JSON.stringify({ id: "mock", result: { type: "pane_current", pane: { pane_id: pane.pane_id } } });
      pane.output += `P55CUR_${m[1]}|ENV=1|WS=${pane.workspace_id}|TAB=${pane.tab_id}|PANE=${pane.pane_id}|HAS=1|CUR=${curPayload}\n`;
    }

    m = text.match(/P55SPL_'\s*(?:\+\s*)?'([^']+)'/);
    if (m) pane.output += `P55SPL_${m[1]}:${pane.env.PROBE_55_SPLIT ?? ""}\n`;

    m = text.match(/P55TCD_'\s*(?:\+\s*)?'([^']+)'/);
    if (m) {
      const tok = m[1];
      pane.output += `P55TC_${tok}:git:1:git version 2.45.0\n`;
      pane.output += `P55TC_${tok}:gh:1:gh version 2.50.0 (2026-01-01)\n`;
      pane.output += `P55TC_${tok}:node:1:v22.0.0\n`;
      pane.output += `P55TCD_${tok}\n`;
    }
    pane.revision += 1;
  }

  function parseFlagValue(args, flag) {
    const idx = args.indexOf(flag);
    return idx >= 0 ? args[idx + 1] : null;
  }

  function parseEnvFlags(args) {
    const env = {};
    for (let i = 0; i < args.length; i += 1) {
      if (args[i] === "--env" && args[i + 1]) {
        const eq = args[i + 1].indexOf("=");
        if (eq > 0) env[args[i + 1].slice(0, eq)] = args[i + 1].slice(eq + 1);
      }
    }
    return env;
  }

  function syncFocusFlags() {
    for (const w of workspaces.values()) w.focused = w.workspace_id === focusedWorkspaceId;
    for (const t of tabs.values()) t.focused = t.tab_id === focusedTabId;
    for (const p of panes.values()) p.focused = p.pane_id === focusedPaneId;
  }

  async function execFile(_bin, rawArgs) {
    let args = [...rawArgs];
    if (args[0] === "--machine" || args[0] === "--session") {
      args = args.slice(2);
    }

    if (args[0] === "status" && args.includes("--json")) {
      if (unreachable) return errJson("server_unreachable", "cannot connect to local server");
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          server: { status: "running", running: true, version: "0.9.5", protocol: 22, socket: socketPath },
        }),
        stderr: "",
      };
    }

    if (args[0] === "machine" && args[1] === "status") {
      if (unreachable) return errJson("machine_unreachable", "ssh connection refused");
      return {
        exitCode: 0,
        stdout: JSON.stringify({ status: "connected", version: "0.9.5", protocol: 22 }),
        stderr: "",
      };
    }

    if (args[0] === "api" && args[1] === "schema") {
      return { exitCode: 0, stdout: JSON.stringify(mockSchema), stderr: "" };
    }

    if (unreachable) {
      return errJson("connection_failed", "mock host unreachable");
    }

    if (args[0] === "api" && args[1] === "snapshot") {
      syncFocusFlags();
      return okJson({
        type: "session_snapshot",
        snapshot: {
          version: "0.9.5",
          protocol: 22,
          focused_workspace_id: focusedWorkspaceId,
          focused_tab_id: focusedTabId,
          focused_pane_id: focusedPaneId,
          workspaces: [...workspaces.values()],
          tabs: [...tabs.values()],
          panes: [...panes.values()].map(({ output, env, ...rest }) => rest),
          agents: [],
        },
      });
    }

    if (args[0] === "workspace") {
      const sub = args[1];
      if (sub === "list") {
        syncFocusFlags();
        return okJson({ type: "workspace_list", workspaces: [...workspaces.values()] });
      }
      if (sub === "create") {
        const wsId = `w${++idSeq}`;
        const tabId = `${wsId}:t1`;
        const paneId = `${wsId}:p1`;
        const focus = args.includes("--focus");
        const label = parseFlagValue(args, "--label") ?? wsId;
        const env = parseEnvFlags(args);
        const ws = { workspace_id: wsId, label, focused: focus, active_tab_id: tabId };
        const tab = { tab_id: tabId, workspace_id: wsId, label: "shell", focused: focus };
        const pane = {
          pane_id: paneId,
          workspace_id: wsId,
          tab_id: tabId,
          label: null,
          title: osName === "windows" ? "pwsh" : "zsh",
          terminal_title: osName === "windows" ? "pwsh" : "zsh",
          terminal_title_stripped: osName === "windows" ? "pwsh" : "zsh",
          agent_status: "unknown",
          revision: 1,
          focused: focus,
          env,
          output: "",
        };
        workspaces.set(wsId, ws);
        tabs.set(tabId, tab);
        panes.set(paneId, pane);
        if (focus) {
          focusedWorkspaceId = wsId;
          focusedTabId = tabId;
          focusedPaneId = paneId;
        }
        syncFocusFlags();
        return okJson({ type: "workspace_created", workspace: ws, tab, root_pane: pane });
      }
      if (sub === "get") {
        const ws = workspaces.get(args[2]);
        if (!ws) return errJson("workspace_not_found", `workspace ${args[2]} not found`);
        syncFocusFlags();
        return okJson({ type: "workspace_info", workspace: ws });
      }
      if (sub === "rename") {
        const ws = workspaces.get(args[2]);
        if (!ws) return errJson("workspace_not_found", `workspace ${args[2]} not found`);
        ws.label = args[3];
        return okJson({ type: "workspace_info", workspace: ws });
      }
      if (sub === "focus") {
        const ws = workspaces.get(args[2]);
        if (!ws) return errJson("workspace_not_found", `workspace ${args[2]} not found`);
        focusedWorkspaceId = ws.workspace_id;
        focusedTabId = ws.active_tab_id;
        syncFocusFlags();
        return okJson({ type: "ok" });
      }
      if (sub === "close") {
        const wsId = args[2];
        if (!workspaces.has(wsId)) return errJson("workspace_not_found", `workspace ${wsId} not found`);
        if (leakWorkspace && wsId !== "w1" && workspaces.get(wsId)?.label?.includes("probe-55-")) {
          return errJson("internal_error", "simulated leak: failed to close workspace");
        }
        workspaces.delete(wsId);
        for (const [tid, t] of tabs) if (t.workspace_id === wsId) tabs.delete(tid);
        for (const [pid, p] of panes) if (p.workspace_id === wsId) panes.delete(pid);
        return okJson({ type: "ok" });
      }
    }

    if (args[0] === "tab") {
      const sub = args[1];
      if (sub === "list") {
        const wsFilter = parseFlagValue(args, "--workspace");
        const list = [...tabs.values()].filter((t) => !wsFilter || t.workspace_id === wsFilter);
        return okJson({ type: "tab_list", tabs: list });
      }
      if (sub === "create") {
        const wsId = parseFlagValue(args, "--workspace") ?? focusedWorkspaceId;
        if (!workspaces.has(wsId)) return errJson("workspace_not_found", `workspace ${wsId} not found`);
        const tabId = `${wsId}:t${++idSeq}`;
        const paneId = `${wsId}:p${++idSeq}`;
        const focus = args.includes("--focus");
        const label = parseFlagValue(args, "--label") ?? tabId;
        const tab = { tab_id: tabId, workspace_id: wsId, label, focused: focus };
        const pane = {
          pane_id: paneId,
          workspace_id: wsId,
          tab_id: tabId,
          label: null,
          title: "shell",
          terminal_title: "shell",
          terminal_title_stripped: "shell",
          agent_status: "unknown",
          revision: 1,
          focused: focus,
          env: parseEnvFlags(args),
          output: "",
        };
        tabs.set(tabId, tab);
        panes.set(paneId, pane);
        if (focus) {
          focusedWorkspaceId = wsId;
          focusedTabId = tabId;
          focusedPaneId = paneId;
        }
        return okJson({ type: "tab_created", tab, root_pane: pane });
      }
      if (sub === "get") {
        const tab = tabs.get(args[2]);
        if (!tab) return errJson("tab_not_found", `tab ${args[2]} not found`);
        return okJson({ type: "tab_info", tab });
      }
      if (sub === "rename") {
        const tab = tabs.get(args[2]);
        if (!tab) return errJson("tab_not_found", `tab ${args[2]} not found`);
        tab.label = args[3];
        return okJson({ type: "tab_info", tab });
      }
      if (sub === "focus") {
        const tab = tabs.get(args[2]);
        if (!tab) return errJson("tab_not_found", `tab ${args[2]} not found`);
        focusedWorkspaceId = tab.workspace_id;
        focusedTabId = tab.tab_id;
        syncFocusFlags();
        return okJson({ type: "ok" });
      }
      if (sub === "close") {
        const tab = tabs.get(args[2]);
        if (!tab) return errJson("tab_not_found", `tab ${args[2]} not found`);
        tabs.delete(args[2]);
        for (const [pid, p] of panes) if (p.tab_id === args[2]) panes.delete(pid);
        return okJson({ type: "ok" });
      }
    }

    if (args[0] === "pane") {
      const sub = args[1];
      if (sub === "list") {
        const wsFilter = parseFlagValue(args, "--workspace");
        const list = [...panes.values()]
          .filter((p) => !wsFilter || p.workspace_id === wsFilter)
          .map(({ output, env, ...rest }) => rest);
        return okJson({ type: "pane_list", panes: list });
      }
      if (sub === "get") {
        const p = panes.get(args[2]);
        if (!p) return errJson("pane_not_found", `pane ${args[2]} not found`);
        const { output, env, ...rest } = p;
        return okJson({ type: "pane_info", pane: rest });
      }
      if (sub === "split") {
        const target = panes.get(args[2]);
        if (!target) return errJson("pane_not_found", `pane ${args[2]} not found`);
        const paneId = `${target.workspace_id}:p${++idSeq}`;
        const pane = {
          pane_id: paneId,
          workspace_id: target.workspace_id,
          tab_id: target.tab_id,
          label: null,
          title: "shell",
          terminal_title: "shell",
          terminal_title_stripped: "shell",
          agent_status: "unknown",
          revision: 1,
          focused: args.includes("--focus"),
          env: parseEnvFlags(args),
          output: "",
        };
        panes.set(paneId, pane);
        const { output, env, ...rest } = pane;
        return okJson({ type: "pane_info", pane: rest });
      }
      if (sub === "rename") {
        const p = panes.get(args[2]);
        if (!p) return errJson("pane_not_found", `pane ${args[2]} not found`);
        p.label = args[3];
        const { output, env, ...rest } = p;
        return okJson({ type: "pane_info", pane: rest });
      }
      if (sub === "focus") {
        // Real CLI requires --direction, rejecting a bare pane ID
        if (!args.includes("--direction")) {
          return { exitCode: 2, stdout: "", stderr: "error: missing required --direction" };
        }
        return okJson({ type: "pane_focus_direction" });
      }
      if (sub === "close") {
        if (!panes.has(args[2])) return errJson("pane_not_found", `pane ${args[2]} not found`);
        if (leakWorkspace && panes.get(args[2])?.workspace_id !== "w1") {
          return errJson("internal_error", "simulated leak: pane close failed");
        }
        panes.delete(args[2]);
        return okJson({ type: "ok" });
      }
      if (sub === "run") {
        const p = panes.get(args[2]);
        if (!p) return errJson("pane_not_found", `pane ${args[2]} not found`);
        simulateShell(p, args[3] ?? "");
        return okJson({ type: "ok" });
      }
      if (sub === "send-text") {
        const p = panes.get(args[2]);
        if (!p) return errJson("pane_not_found", `pane ${args[2]} not found`);
        p.pendingText = (p.pendingText ?? "") + (args[3] ?? "");
        return okJson({ type: "ok" });
      }
      if (sub === "send-keys") {
        const p = panes.get(args[2]);
        if (!p) return errJson("pane_not_found", `pane ${args[2]} not found`);
        const keys = args.slice(3);
        const valid = new Set(["enter", "esc", "ctrl+c", "backspace", "up"]);
        if (keys.some((k) => !valid.has(k))) return errJson("invalid_key", "unknown key");
        if (keys.includes("enter") && p.pendingText) {
          simulateShell(p, p.pendingText);
          p.pendingText = "";
        }
        return okJson({ type: "ok" });
      }
      if (sub === "wait-output") {
        const p = panes.get(args[2]);
        if (!p) return errJson("pane_not_found", `pane ${args[2]} not found`);
        const match = parseFlagValue(args, "--match");
        const stripped = p.output.replace(/\x1b\[[0-9;]*m/g, "");
        if (match && stripped.includes(match)) {
          return okJson({ type: "output_matched", pane_id: p.pane_id, revision: p.revision });
        }
        return errJson("timeout", `output did not match ${match}`);
      }
      if (sub === "read") {
        const p = panes.get(args[2]);
        if (!p) return errJson("pane_not_found", `pane ${args[2]} not found`);
        const isAnsi = parseFlagValue(args, "--format") === "ansi" || args.includes("--ansi");
        const text = isAnsi ? p.output : p.output.replace(/\x1b\[[0-9;]*m/g, "");
        return { exitCode: 0, stdout: text, stderr: "" };
      }
      if (sub === "process-info") {
        const pid = parseFlagValue(args, "--pane");
        const p = panes.get(pid);
        if (!p) return errJson("pane_not_found", `pane ${pid} not found`);
        return okJson({
          type: "pane_process_info",
          process_info: {
            pane_id: pid,
            shell_pid: 1234,
            foreground_processes: [{ pid: 1234, name: osName === "windows" ? "pwsh" : "zsh" }],
          },
        });
      }
    }

    if (args[0] === "agent" && args[1] === "get") {
      return errJson("agent_not_found", `no recognized agent in pane ${args[2]}`);
    }

    return errJson("unknown_command", `mock does not implement: ${args.join(" ")}`);
  }

  async function socketProbe(_path, reqObj, opts = {}) {
    if (reqObj.method === "ping") {
      return {
        ok: true,
        responses: [{ id: reqObj.id, result: { type: "pong", version: "0.9.5", protocol: 22 } }],
        durationMs: 1,
      };
    }
    if (reqObj.method === "events.subscribe") {
      if (typeof opts.onAfterFirstLine === "function") {
        await opts.onAfterFirstLine();
      }
      return {
        ok: true,
        responses: [
          { id: reqObj.id, result: { type: "subscription_started" } },
          { event: { type: "pane_updated" } },
        ],
        durationMs: 2,
      };
    }
    return { ok: false, responses: [], error: "unsupported mock method", durationMs: 1 };
  }

  return { execFile, socketProbe };
}

export async function runSelfTest() {
  const results = [];
  function assert(name, condition, detail = "") {
    results.push({ name, ok: Boolean(condition), detail });
  }

  const fixtureYaml = [
    "# Synthetic fixture config",
    "hosts:",
    "  alpha-box:",
    "    os: linux # comment",
    '    projects: "/home/example-user/work"',
    "    herdr: ssh-alpha",
    "  beta-box:",
    "    os: macos",
    "    projects: '/Users/example-user/work'",
    "    herdr: ssh-beta",
    "  alpha-box-win:",
    "    os: windows",
    "    projects: C:\\Users\\example-user\\work",
    "    herdr: ssh-alpha-win",
    "  ignored-box:",
    "    os: linux",
    "    projects: /home/example-user/ignored",
    "parity:",
    "  repo: example-org/example-repo",
  ].join("\n");

  const targets = parseHostsConfig(fixtureYaml, "darwin");
  assert(
    "parseHostsConfig returns controller + 3 herdr hosts in order",
    targets.length === 4 &&
      targets[0].role === "the controller" &&
      targets[0].os === "macos" &&
      targets[0].machine === null &&
      targets[1].role === "the Linux host" &&
      targets[1].machine === "ssh-alpha" &&
      targets[2].role === "the macOS host" &&
      targets[2].machine === "ssh-beta" &&
      targets[3].role === "the Windows host" &&
      targets[3].machine === "ssh-alpha-win",
    JSON.stringify(targets),
  );

  const secrets = collectSecrets(fixtureYaml, targets, {
    homes: ["/Users/example-user"],
    accounts: ["example-user"],
  });
  const dirty =
    "Host alpha-box-win (ssh-alpha-win) and alpha-box (ssh-alpha) at C:\\Users\\example-user\\work and /home/example-user/work and /Users/example-user/.config";
  const cleaned = sanitizeText(dirty, secrets);
  assert(
    "sanitizeText removes all host/machine/projects/home/account strings",
    !cleaned.includes("alpha-box") &&
      !cleaned.includes("ssh-alpha") &&
      !cleaned.includes("example-user") &&
      cleaned.includes("<host>") &&
      cleaned.includes("<projects>") &&
      cleaned.includes("<home>"),
    cleaned,
  );

  const seenCalls = [];
  const fakeExec = async (_bin, args) => {
    seenCalls.push(args);
    if (args.includes("fail")) {
      return { exitCode: 1, stdout: "", stderr: JSON.stringify({ error: { code: "pane_not_found", message: "missing" } }) };
    }
    return { exitCode: 0, stdout: JSON.stringify({ ok: true }), stderr: "" };
  };
  const remoteRunner = createHerdrRunner({ execFile: fakeExec, machine: "ssh-alpha" });
  const localSessRunner = createHerdrRunner({ execFile: fakeExec, session: "iso-sess" });
  const okRes = await remoteRunner.run(["api", "snapshot"]);
  const errRes = await remoteRunner.run(["fail"]);
  await remoteRunner.runLocal(["machine", "status", "ssh-alpha", "--json"]);
  await localSessRunner.run(["status", "--json"]);
  assert(
    "createHerdrRunner builds --machine, --session, localOnly args and parses JSON/errors",
    okRes.ok &&
      okRes.json?.ok === true &&
      typeof okRes.durationMs === "number" &&
      !errRes.ok &&
      errRes.errorCode === "pane_not_found" &&
      seenCalls[0][0] === "--machine" &&
      seenCalls[2][0] === "machine" &&
      seenCalls[3][0] === "--session",
    JSON.stringify(seenCalls),
  );

  const ctrlHarness = createMockHerdrHarness({ osName: "macos" });
  const ctrlReport = await probeHost(targets[0], {
    execFile: ctrlHarness.execFile,
    socketProbe: ctrlHarness.socketProbe,
    runSuffix: "t1",
    settleMs: 0,
    secrets,
  });
  const opIds = Object.keys(ctrlReport.operations);
  assert(
    "all 18 OPERATIONS present in exact order on controller",
    opIds.length === 18 && OPERATIONS.every((op, i) => opIds[i] === op.id),
    `got ${opIds.length} ops`,
  );
  assert(
    "controller operations match expected statuses and cleanup passes",
    ctrlReport.reachable === true &&
      ctrlReport.cleanup.ok === true &&
      ctrlReport.operations.available.status === "works" &&
      ctrlReport.operations.exec.status === "workaround" &&
      ctrlReport.operations.put.status === "workaround" &&
      ctrlReport.operations.open.status === "partial" &&
      ctrlReport.operations.send.status === "partial" &&
      ctrlReport.operations.keys.status === "works" &&
      ctrlReport.operations.capture.status === "works" &&
      ctrlReport.operations.status.status === "partial" &&
      ctrlReport.operations.watch.status === "works" &&
      ctrlReport.operations.alive.status === "works" &&
      ctrlReport.operations.rename.status === "works" &&
      ctrlReport.operations.focus.status === "partial" &&
      ctrlReport.operations.close.status === "works" &&
      ctrlReport.operations.isCurrent.status === "works" &&
      ctrlReport.operations.split.status === "works" &&
      ctrlReport.operations.adopt.status === "works" &&
      ctrlReport.operations.find.status === "works" &&
      ctrlReport.operations.epoch.status === "not_possible" &&
      ctrlReport.toolchain.git.present &&
      ctrlReport.toolchain.gh.present &&
      ctrlReport.toolchain.node.present,
    JSON.stringify(
      Object.fromEntries(Object.entries(ctrlReport.operations).map(([k, v]) => [k, v.status])),
    ),
  );

  const winHarness = createMockHerdrHarness({ osName: "windows" });
  const winReport = await probeHost(targets[3], {
    execFile: winHarness.execFile,
    socketProbe: winHarness.socketProbe,
    runSuffix: "t2",
    settleMs: 0,
    secrets,
  });
  assert(
    "Windows remote probe runs PowerShell syntax, reports partial remote watch, and cleans up",
    winReport.reachable === true &&
      winReport.cleanup.ok === true &&
      winReport.operations.exec.status === "workaround" &&
      winReport.operations.put.status === "workaround" &&
      winReport.operations.watch.status === "partial" &&
      winReport.operations.keys.status === "works",
    JSON.stringify({
      exec: winReport.operations.exec.status,
      put: winReport.operations.put.status,
      watch: winReport.operations.watch.status,
      cleanup: winReport.cleanup.ok,
    }),
  );

  const leakHarness = createMockHerdrHarness({ osName: "linux", leakWorkspace: true });
  const leakReport = await probeHost(targets[1], {
    execFile: leakHarness.execFile,
    socketProbe: leakHarness.socketProbe,
    runSuffix: "t3",
    settleMs: 0,
    secrets,
  });
  assert(
    "cleanup verification detects leaked probe-55-* resources",
    leakReport.cleanup.ok === false && leakReport.cleanup.leaked.workspaces.length > 0,
    JSON.stringify(leakReport.cleanup),
  );

  const downHarness = createMockHerdrHarness({ osName: "linux", unreachable: true });
  const downReport = await probeHost(targets[1], {
    execFile: downHarness.execFile,
    socketProbe: downHarness.socketProbe,
    runSuffix: "t4",
    settleMs: 0,
    secrets,
  });
  assert(
    "unreachable host marks available=error, skips remaining 17 ops, and stays clean",
    downReport.reachable === false &&
      downReport.operations.available.status === "error" &&
      OPERATIONS.slice(1).every((op) => downReport.operations[op.id].status === "skipped") &&
      downReport.cleanup.ok === true,
    JSON.stringify({ reachable: downReport.reachable, avail: downReport.operations.available.status }),
  );

  const fullReport = sanitizeDeep(
    {
      generatedAt: "2026-01-01T00:00:00.000Z",
      prefix: DEFAULT_PREFIX,
      hosts: [ctrlReport, winReport, downReport],
    },
    secrets,
  );
  const jsonText = formatJson(fullReport);
  const mdText = formatMarkdown(fullReport);
  const parsedJson = JSON.parse(jsonText);
  const forbidden = ["alpha-box", "beta-box", "ssh-alpha", "ssh-beta", "example-user", "ignored-box"];
  const leakedInOutput = forbidden.filter((tok) => jsonText.includes(tok) || mdText.includes(tok));
  assert(
    "formatJson and formatMarkdown render all 18 ops and leak zero private tokens",
    parsedJson.hosts.length === 3 &&
      OPERATIONS.every((op) => mdText.includes(`\`${op.id}\``)) &&
      mdText.includes("the controller") &&
      mdText.includes("the Windows host") &&
      leakedInOutput.length === 0,
    leakedInOutput.length ? `leaked: ${leakedInOutput.join(", ")}` : "ok",
  );

  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  return { ok: failed === 0, passed, failed, results };
}

function parseMachineOverrides(rawList = []) {
  const overrides = [];
  for (const item of rawList) {
    const eq = item.indexOf("=");
    if (eq <= 0 || eq === item.length - 1) {
      throw new Error(`Invalid --machine-override "${item}": expected <role>=<label>`);
    }
    overrides.push({
      roleFilter: item.slice(0, eq).trim().toLowerCase(),
      machine: item.slice(eq + 1).trim(),
    });
  }
  return overrides;
}

function usageText() {
  return [
    "Usage: bun tools/lane-probe/herdr.mjs [options]",
    "",
    "Options:",
    "  --config <path>                    Lane config YAML (default ~/.config/lane/config.yaml)",
    "  --format <both|json|markdown>      Output format (default both)",
    "  --json-out <path>                  Write JSON report to file",
    "  --md-out <path>                    Write Markdown report to file",
    "  --host <role-substring>            Filter probed hosts (e.g. controller, linux, macos, windows)",
    "  --machine-override <role>=<label>  Override herdr machine label for a host role (repeatable)",
    "  --session <name>                   Use a named local herdr session for the controller",
    "  --prefix <prefix>                  Prefix for probe artifacts (default probe-55-)",
    "  --self-test                        Run built-in unit tests and exit",
    "  --help, -h                         Show this help",
  ].join("\n");
}

async function main(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv,
    options: {
      config: { type: "string" },
      format: { type: "string", default: "both" },
      "json-out": { type: "string" },
      "md-out": { type: "string" },
      host: { type: "string" },
      "machine-override": { type: "string", multiple: true },
      session: { type: "string" },
      prefix: { type: "string", default: DEFAULT_PREFIX },
      "self-test": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    strict: true,
    allowPositionals: false,
  });

  if (values.help) {
    process.stdout.write(`${usageText()}\n`);
    return 0;
  }

  if (values["self-test"]) {
    const res = await runSelfTest();
    for (const item of res.results) {
      const mark = item.ok ? "PASS" : "FAIL";
      process.stdout.write(`[${mark}] ${item.name}${item.ok ? "" : ` — ${item.detail}`}\n`);
    }
    process.stdout.write(`\nSelf-test summary: ${res.passed}/${res.results.length} passed\n`);
    return res.ok ? 0 : 1;
  }

  const format = values.format ?? "both";
  if (!["both", "json", "markdown"].includes(format)) {
    throw new Error(`Invalid --format "${format}": expected both, json, or markdown`);
  }

  const configPath = values.config
    ? resolve(values.config)
    : join(homedir(), ".config", "lane", "config.yaml");
  const yamlText = existsSync(configPath) ? readFileSync(configPath, "utf8") : "";
  let targets = parseHostsConfig(yamlText, process.platform);

  const overrides = parseMachineOverrides(values["machine-override"] ?? []);
  const overrideMachines = [];
  for (const ov of overrides) {
    overrideMachines.push(ov.machine);
    for (const target of targets) {
      if (
        target.role.toLowerCase().includes(ov.roleFilter) ||
        target.os.toLowerCase().includes(ov.roleFilter)
      ) {
        target.machine = ov.machine;
      }
    }
  }

  const localUser = (() => {
    try {
      return userInfo().username;
    } catch {
      return null;
    }
  })();
  const localHost = (() => {
    try {
      return hostname();
    } catch {
      return null;
    }
  })();

  const secrets = collectSecrets(yamlText, targets, {
    hosts: localHost ? [localHost, localHost.split(".")[0]] : [],
    machines: overrideMachines,
    homes: [homedir()],
    accounts: localUser ? [localUser] : [],
  });

  if (values.host) {
    const needle = values.host.toLowerCase();
    targets = targets.filter(
      (t) => t.role.toLowerCase().includes(needle) || t.os.toLowerCase().includes(needle),
    );
  }

  const hostReports = [];
  for (const target of targets) {
    const hostReport = await probeHost(target, {
      prefix: values.prefix,
      session: values.session ?? null,
      secrets,
    });
    hostReports.push(hostReport);
  }

  const report = sanitizeDeep(
    {
      generatedAt: new Date().toISOString(),
      prefix: values.prefix,
      hosts: hostReports,
    },
    secrets,
  );

  const jsonOutput = formatJson(report);
  const mdOutput = formatMarkdown(report);

  if (values["json-out"]) {
    const outPath = resolve(values["json-out"]);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, jsonOutput, "utf8");
  }
  if (values["md-out"]) {
    const outPath = resolve(values["md-out"]);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, mdOutput, "utf8");
  }

  if (format === "json") {
    process.stdout.write(jsonOutput);
  } else if (format === "markdown") {
    process.stdout.write(mdOutput);
  } else {
    process.stdout.write(mdOutput);
    process.stdout.write("\n```json\n");
    process.stdout.write(jsonOutput);
    process.stdout.write("```\n");
  }

  const allClean = hostReports.every((h) => h.cleanup?.ok !== false);
  return allClean ? 0 : 1;
}

function isMain(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(metaUrl)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isMain(import.meta.url)) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      process.stderr.write(`Error: ${err?.message ?? String(err)}\n`);
      process.exitCode = 2;
    });
}
