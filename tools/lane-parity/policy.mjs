import { isAbsolute } from "node:path";

export const CARRIED_COMMANDS = new Set([
  "add",
  "remove",
  "rm",
  "rename",
  "merge",
  "rebase",
  "open",
  "close",
  "resurrect",
  "list",
  "ls",
  "path",
  "sync-files",
  "status",
  "send",
  "capture",
  "wait",
  "run",
  "reap-agents",
  "shell",
  "init",
  "config",
  "remote",
  "completions",
]);

export const FORBIDDEN_REMOTE_SUBCOMMANDS = new Set(["login", "setup"]);

export const HIDDEN_REMOTE_SUBCOMMANDS = new Set([
  "attach",
  "git-ssh",
  "node",
  "observer",
  "exec",
  "hydrate",
  "export",
]);

// Matches src/agent_trust.rs Store::path. Kinds without a dir_env (e.g. agy)
// cannot be isolated from the operator's own agent directory and are refused.
export const AGENT_DIR_ENV = Object.freeze({
  claude: "CLAUDE_CONFIG_DIR",
  codex: "CODEX_HOME",
  grok: "GROK_HOME",
  muse: "XDG_CONFIG_HOME",
});

export const ALLOWED_STUB_AGENTS = Object.freeze(["claude", "codex", "grok", "muse", "stub"]);

export const COMPARE_FIELDS = Object.freeze([
  "exit",
  "stdout",
  "json",
  "worktrees",
  "branches",
  "files",
  "session",
]);

const COMPARE_FIELD_SET = new Set(COMPARE_FIELDS);
const WORKREX_BIN_NAMES = new Set([
  "workrex",
  "workrex.exe",
  "workrex.cmd",
  "workrex.bat",
  "workrex.ps1",
]);
const SHELL_WRAPPERS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish", "pwsh", "cmd", "cmd.exe"]);
const AGENT_SHORT_VALUE_FLAGS = {
  add: new Set(["p", "P", "l", "n", "r"]),
  open: new Set(["p", "P", "l"]),
};
const WRAPPER_VALUE_FLAGS = {
  env: new Set(["-u", "--unset", "-C", "--chdir", "-S", "--split-string"]),
  timeout: new Set(["-k", "--kill-after", "-s", "--signal"]),
  nice: new Set(["-n", "--adjustment"]),
  stdbuf: new Set(["-i", "--input", "-o", "--output", "-e", "--error"]),
  ionice: new Set(["-c", "--class", "-n", "--classdata", "-p", "--pid"]),
  sudo: new Set(["-u", "-g", "-C", "-h", "-p", "-r", "-t", "-U"]),
  command: new Set(),
  exec: new Set(["-a"]),
  nohup: new Set(),
  time: new Set(["-f", "-o"]),
  chrt: new Set(),
  taskset: new Set(["-c", "-p"]),
};

export class ParityRefusalError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ParityRefusalError";
    this.code = code;
  }
}

function executableBaseName(token) {
  const parts = token.split(/[\\/]/);
  return (parts[parts.length - 1] ?? "").toLowerCase();
}

function isWorkrexExecutable(token) {
  return WORKREX_BIN_NAMES.has(executableBaseName(token));
}

function checkAgentFlags(cmd, rest, allowedSet) {
  const shortValueFlags = AGENT_SHORT_VALUE_FLAGS[cmd] ?? null;
  for (let i = 0; i < rest.length; i += 1) {
    const tok = rest[i];
    if (tok === "--") break;

    if (tok.startsWith("--agent=")) {
      const val = tok.slice("--agent=".length);
      if (!allowedSet.has(val)) {
        return {
          kind: "refuse",
          code: "disallowed-agent",
          reason: `agent "${val}" is not in allowed stub agents`,
        };
      }
      continue;
    }

    if (tok === "--agent") {
      const val = rest[i + 1];
      if (!val || !allowedSet.has(val)) {
        return {
          kind: "refuse",
          code: "disallowed-agent",
          reason: `agent "${val ?? ""}" is not in allowed stub agents`,
        };
      }
      i += 1;
      continue;
    }

    if (!shortValueFlags) continue;

    if (tok.startsWith("-") && !tok.startsWith("--") && tok.length >= 2) {
      for (let j = 1; j < tok.length; j += 1) {
        const ch = tok[j];
        if (ch === "a") {
          let val;
          if (j + 1 < tok.length) {
            const raw = tok.slice(j + 1);
            val = raw.startsWith("=") ? raw.slice(1) : raw;
          } else {
            val = rest[i + 1];
            i += 1;
          }
          if (!val || !allowedSet.has(val)) {
            return {
              kind: "refuse",
              code: "disallowed-agent",
              reason: `agent "${val ?? ""}" is not in allowed stub agents`,
            };
          }
          break;
        }
        if (shortValueFlags.has(ch)) {
          if (j + 1 === tok.length) {
            i += 1;
          }
          break;
        }
      }
    }
  }
  return null;
}

function hasShortForceFlag(token) {
  return /^-[A-Za-z]+$/.test(token) && token.includes("f");
}

export function classifyInvocation(argv, opts = {}) {
  if (!Array.isArray(argv) || argv.length === 0 || !argv.every((a) => typeof a === "string")) {
    return { kind: "refuse", code: "invalid-argv", reason: "argv must be a non-empty string array" };
  }

  const cmd = argv[0];
  if (!cmd || cmd.startsWith("-")) {
    return { kind: "refuse", code: "missing-command", reason: `expected a command, got "${cmd}"` };
  }
  if (cmd.startsWith("_")) {
    return { kind: "refuse", code: "hidden-command", reason: `hidden command "${cmd}" is refused` };
  }
  if (!CARRIED_COMMANDS.has(cmd)) {
    return { kind: "refuse", code: "non-carried-command", reason: `command "${cmd}" is not carried` };
  }

  const rest = argv.slice(1);
  const allowedSet = new Set(opts.allowedAgents ?? ALLOWED_STUB_AGENTS);
  const agentRefusal = checkAgentFlags(cmd, rest, allowedSet);
  if (agentRefusal) return agentRefusal;

  if (cmd === "remote") {
    let subIndex = -1;
    for (let i = 0; i < rest.length; i += 1) {
      const tok = rest[i];
      if (tok === "--") break;
      if (!tok.startsWith("-")) {
        subIndex = i;
        break;
      }
    }
    if (subIndex !== -1) {
      const sub = rest[subIndex];
      if (sub.startsWith("_") || HIDDEN_REMOTE_SUBCOMMANDS.has(sub)) {
        return {
          kind: "refuse",
          code: "hidden-remote-subcommand",
          reason: `hidden remote subcommand "remote ${sub}" is refused`,
        };
      }
      if (FORBIDDEN_REMOTE_SUBCOMMANDS.has(sub)) {
        return {
          kind: "refuse",
          code: "forbidden-remote-subcommand",
          reason: `remote subcommand "remote ${sub}" is refused through both tools`,
        };
      }
      if (sub === "gc") {
        const gcArgs = rest.slice(subIndex + 1);
        const beforeSep = [];
        for (const tok of gcArgs) {
          if (tok === "--") break;
          beforeSep.push(tok);
        }
        const isDryRun = beforeSep.includes("--dry-run");
        if (!isDryRun) {
          return {
            kind: "lane-only",
            reason: "remote gc without --dry-run must never run through workrex",
          };
        }
      }
    }
  }

  if (cmd === "reap-agents") {
    for (const tok of rest) {
      if (tok === "--") break;
      if (tok === "--force" || hasShortForceFlag(tok)) {
        return {
          kind: "lane-only",
          reason: "reap-agents --force must never run through workrex",
        };
      }
    }
  }

  return { kind: "both" };
}

const SHELL_WORKREX_RE =
  /(?:^|[\\/;\s|&`$(!])workrex(?:\.(?:exe|cmd|bat|ps1))?(?:$|[\s;|&`)'"])/i;

function stepInvokesWorkrex(step) {
  let idx = 0;
  while (idx < step.length) {
    const tok = step[idx];
    if (isWorkrexExecutable(tok)) return true;

    const base = executableBaseName(tok);
    if (Object.hasOwn(WRAPPER_VALUE_FLAGS, base)) {
      const valueFlags = WRAPPER_VALUE_FLAGS[base];
      idx += 1;
      while (idx < step.length) {
        const next = step[idx];
        if (next === "--") {
          idx += 1;
          break;
        }
        if (base === "env" && /^[A-Za-z_][A-Za-z0-9_]*=/.test(next)) {
          idx += 1;
          continue;
        }
        if (base === "env" && (next === "-S" || next === "--split-string")) {
          const splitArg = step[idx + 1] ?? "";
          if (SHELL_WORKREX_RE.test(splitArg)) return true;
          const splitTokens = splitArg.trim().split(/\s+/).filter(Boolean);
          if (splitTokens.length > 0 && stepInvokesWorkrex(splitTokens)) return true;
          idx += 2;
          continue;
        }
        if (base === "env" && (next.startsWith("-S") || next.startsWith("--split-string="))) {
          const splitArg = next.startsWith("-S")
            ? next.slice(2)
            : next.slice("--split-string=".length);
          if (SHELL_WORKREX_RE.test(splitArg)) return true;
          const splitTokens = splitArg.trim().split(/\s+/).filter(Boolean);
          if (splitTokens.length > 0 && stepInvokesWorkrex(splitTokens)) return true;
          idx += 1;
          continue;
        }
        if (next.startsWith("-")) {
          const eqIdx = next.indexOf("=");
          if (eqIdx === -1 && valueFlags.has(next)) {
            idx += 2;
            continue;
          }
          idx += 1;
          continue;
        }
        break;
      }
      if (base === "timeout" && idx < step.length && /^\d/.test(step[idx])) {
        idx += 1;
      }
      continue;
    }

    if (SHELL_WRAPPERS.has(base)) {
      for (let j = idx + 1; j < step.length; j += 1) {
        if (SHELL_WORKREX_RE.test(step[j])) return true;
      }
      return false;
    }

    if (base === "git") {
      for (let j = idx + 1; j < step.length; j += 1) {
        if ((step[j] === "-c" || step[j] === "--config-env") && step[j + 1]) {
          const cfgVal = step[j + 1];
          if (/^alias\.[^=]+=!/i.test(cfgVal) && SHELL_WORKREX_RE.test(cfgVal)) {
            return true;
          }
        }
      }
      return false;
    }

    return false;
  }
  return false;
}

export function validateSetupStep(step, opts = {}) {
  if (!Array.isArray(step) || step.length === 0 || !step.every((s) => typeof s === "string" && s.length > 0)) {
    throw new ParityRefusalError(
      "invalid-setup-step",
      "each setup step must be a non-empty array of non-empty strings",
    );
  }

  if (step[0] === "{tool}") {
    const classification = classifyInvocation(step.slice(1), opts);
    if (classification.kind === "refuse") {
      throw new ParityRefusalError(
        classification.code,
        `refused setup tool invocation: ${classification.reason}`,
      );
    }
    return classification;
  }

  if (stepInvokesWorkrex(step)) {
    throw new ParityRefusalError(
      "direct-workrex-setup",
      "setup step must use {tool}, never invoke workrex directly",
    );
  }

  return { kind: "command" };
}

export function validateCase(parityCase, opts = {}) {
  if (!parityCase || typeof parityCase !== "object" || Array.isArray(parityCase)) {
    throw new ParityRefusalError("invalid-case", "parity case must be an object");
  }
  if (typeof parityCase.name !== "string" || parityCase.name.trim().length === 0) {
    throw new ParityRefusalError("invalid-case", "parity case must have a non-empty name");
  }
  if (typeof parityCase.command !== "string" || !CARRIED_COMMANDS.has(parityCase.command)) {
    throw new ParityRefusalError(
      "non-carried-command",
      `case "${parityCase.name}" has unsupported command "${parityCase.command}"`,
    );
  }
  if (!Array.isArray(parityCase.setup)) {
    throw new ParityRefusalError(
      "invalid-case",
      `case "${parityCase.name}" setup must be an array of string arrays`,
    );
  }
  if (!Array.isArray(parityCase.argv) || parityCase.argv.length === 0) {
    throw new ParityRefusalError(
      "invalid-case",
      `case "${parityCase.name}" argv must be a non-empty string array`,
    );
  }
  if (
    !Array.isArray(parityCase.compare) ||
    parityCase.compare.length === 0 ||
    !parityCase.compare.every((f) => typeof f === "string" && COMPARE_FIELD_SET.has(f))
  ) {
    throw new ParityRefusalError(
      "invalid-compare",
      `case "${parityCase.name}" compare must be a non-empty subset of ${COMPARE_FIELDS.join(", ")}`,
    );
  }
  if (
    parityCase.expectedDifference !== undefined &&
    (typeof parityCase.expectedDifference !== "string" || parityCase.expectedDifference.trim().length === 0)
  ) {
    throw new ParityRefusalError(
      "invalid-case",
      `case "${parityCase.name}" expectedDifference must be a non-empty string when set`,
    );
  }

  let mode = "both";
  let laneOnlyReason = null;

  for (const step of parityCase.setup) {
    const stepClass = validateSetupStep(step, opts);
    if (stepClass.kind === "lane-only") {
      mode = "lane-only";
      laneOnlyReason = laneOnlyReason ?? stepClass.reason;
    }
  }

  const argvClass = classifyInvocation(parityCase.argv, opts);
  if (argvClass.kind === "refuse") {
    throw new ParityRefusalError(
      argvClass.code,
      `case "${parityCase.name}" refused: ${argvClass.reason}`,
    );
  }
  if (argvClass.kind === "lane-only") {
    mode = "lane-only";
    laneOnlyReason = laneOnlyReason ?? argvClass.reason;
  }

  const allTokens = [...parityCase.argv, ...parityCase.setup.flat()];
  const hasHost = allTokens.some((tok) => tok.includes("{host}"));

  return { mode, hasHost, reason: laneOnlyReason };
}

function isRelativeSafePath(value) {
  if (typeof value !== "string" || value.trim().length === 0) return false;
  if (isAbsolute(value)) return false;
  if (value.startsWith("/") || value.startsWith("\\") || value.startsWith("~")) return false;
  if (/^[A-Za-z]:/.test(value)) return false;
  const segments = value.split(/[\\/]/);
  return !segments.some((seg) => seg === "..");
}

export function validateAgentConfigs(agents, { stubPath, nodePath }) {
  if (!agents || typeof agents !== "object" || Array.isArray(agents) || Object.keys(agents).length === 0) {
    throw new ParityRefusalError("invalid-agent-configs", "agents config must be a non-empty object");
  }
  if (typeof stubPath !== "string" || !isAbsolute(stubPath)) {
    throw new ParityRefusalError("invalid-stub-path", "stubPath must be an absolute path");
  }
  if (typeof nodePath !== "string" || !isAbsolute(nodePath)) {
    throw new ParityRefusalError("invalid-node-path", "nodePath must be an absolute path");
  }

  for (const [name, entry] of Object.entries(agents)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new ParityRefusalError("invalid-agent-configs", `agent "${name}" entry must be an object`);
    }
    if (typeof entry.type !== "string" || !Object.hasOwn(AGENT_DIR_ENV, entry.type)) {
      throw new ParityRefusalError(
        "unsupported-agent-kind",
        `agent "${name}" has unsupported or unisolatable type "${entry.type ?? ""}"`,
      );
    }
    if (entry.command !== nodePath || !Array.isArray(entry.args) || entry.args[0] !== stubPath) {
      throw new ParityRefusalError(
        "non-stub-agent",
        `agent "${name}" must invoke only the parity stub via ${nodePath} ${stubPath}`,
      );
    }
    const dirEnvKey = AGENT_DIR_ENV[entry.type];
    const dirVal = entry.env?.[dirEnvKey];
    if (!isRelativeSafePath(dirVal)) {
      throw new ParityRefusalError(
        "unsafe-agent-dir",
        `agent "${name}" must set ${dirEnvKey} to a relative path inside the worktree`,
      );
    }
  }
}
