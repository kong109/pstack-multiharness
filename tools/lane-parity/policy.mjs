import { isAbsolute, posix } from "node:path";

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

export const PROJECT_CONFIG_NAMES = new Set([
  ".workrex.yaml",
  ".workrex.yml",
  ".lane.yaml",
  ".lane.yml",
]);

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

export const CASE_ALLOWED_KEYS = Object.freeze([
  "name",
  "command",
  "setup",
  "argv",
  "compare",
  "expectedDifference",
]);

const CASE_ALLOWED_KEY_SET = new Set(CASE_ALLOWED_KEYS);

export const PROJECT_CONFIG_ALLOWED_KEYS = new Set([
  "main_branch",
  "base_branch",
  "worktree_dir",
  "window_prefix",
  "worktree_naming",
  "worktree_prefix",
  "merge_strategy",
  "merge_keep",
  "confirm_unmerged_removal",
  "files",
  "remote_files",
  "status_format",
  "status_icons",
  "nerdfont",
  "stale_after",
  "stale_after_secs",
  "mode",
  "session_grouping",
  "default_session",
  "window_placement",
  "prompt_file_only",
  "placement",
  "auto_update_check",
  "agent",
  "panes",
  "windows",
  "layouts",
  "post_create",
  "pre_merge",
  "pre_remove",
]);

const COMPARE_FIELD_SET = new Set(COMPARE_FIELDS);
const COMPLETION_SHELLS = new Set(["bash", "zsh", "fish", "powershell", "elvish"]);
const MUX_MODES = new Set(["window", "session"]);
const WAIT_STATUSES = new Set(["working", "waiting", "done"]);
const STUB_MODES = new Set(["agent", "print", "exit", "marker", "auto-name", "editor"]);
const ENDING_STUB_MODES = new Set(["print", "exit", "marker", "auto-name", "editor"]);
export const BRANCH_TEMPLATE_VARIABLES = Object.freeze(["base_name", "agent", "num", "index", "input"]);
export const RULE4_ALPHABETS = Object.freeze([
  "none",
  "name",
  "rel-path",
  "template",
  "free-text",
  "foreach",
  "pr-ref",
  "enum",
  "enum-list",
  "int",
  "stub-command",
]);
export const RULE4_FORBIDDEN_CHARS = Object.freeze([
  "$",
  "`",
  "(",
  ")",
  ";",
  "|",
  "&",
  "<",
  ">",
  "\\",
  '"',
  "'",
  "*",
  "?",
  "!",
  "#",
  "~",
]);
const SHELL_METACHAR_RE = /[;&|`$()<>\[\]{}\n\r"'\\*?~#!\0]/;
const SAFE_NAME_RE = /^(?:\{prefix\}|[A-Za-z0-9])(?:[A-Za-z0-9._/-]|\{prefix\})*$/;
const SAFE_PATH_SEGMENT_RE = /^(?:\{prefix\}|[A-Za-z0-9])(?:[A-Za-z0-9._-]|\{prefix\})*$/;
const BRANCH_TEMPLATE_VAR_ALT = BRANCH_TEMPLATE_VARIABLES.join("|");
const SAFE_BRANCH_TEMPLATE_RE = new RegExp(
  `^(?:\\{prefix\\}|\\{\\{ ?(?:${BRANCH_TEMPLATE_VAR_ALT}) ?\\}\\}|[A-Za-z0-9])(?:\\{prefix\\}|\\{\\{ ?(?:${BRANCH_TEMPLATE_VAR_ALT}) ?\\}\\}|[A-Za-z0-9._/-])*$`,
);
const SAFE_FREE_TEXT_RE = new RegExp(
  `^(?:[A-Za-z0-9._/ ,:]|\\{prefix\\}|\\{\\{ ?(?:${BRANCH_TEMPLATE_VAR_ALT}) ?\\}\\})(?:[A-Za-z0-9._/ ,:-]|\\{prefix\\}|\\{\\{ ?(?:${BRANCH_TEMPLATE_VAR_ALT}) ?\\}\\})*$`,
);
const SAFE_FREE_TEXT_MULTILINE_RE = new RegExp(
  `^(?:[A-Za-z0-9._/ ,:\\n]|\\{prefix\\}|\\{\\{ ?(?:${BRANCH_TEMPLATE_VAR_ALT}) ?\\}\\})(?:[A-Za-z0-9._/ ,:\\n-]|\\{prefix\\}|\\{\\{ ?(?:${BRANCH_TEMPLATE_VAR_ALT}) ?\\}\\})*$`,
);
const SAFE_AGENT_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const POSITIVE_INT_RE = /^[1-9][0-9]*$/;
const GITHUB_PR_URL_RE = /^https:\/\/github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/pull\/\d+\/?$/;

export const FREE_TEXT_MAX_LENGTH = 4096;
export const FILE_CONTENT_MAX_BYTES = 65536;
export const BRANCH_TEMPLATE_MAX_LENGTH = 256;

const PANE_ALLOWED_KEYS = new Set([
  "name",
  "command",
  "focus",
  "split",
  "size",
  "percentage",
  "target",
  "zoom",
]);
const WINDOW_ALLOWED_KEYS = new Set(["name", "panes"]);
const LAYOUT_ALLOWED_KEYS = new Set(["panes"]);
const FILES_ALLOWED_KEYS = new Set(["copy", "symlink"]);
const STATUS_ICONS_ALLOWED_KEYS = new Set(["working", "waiting", "done"]);

const HELP_REFUSED = Object.freeze({
  long: "--help",
  short: "h",
  code: "disallowed-option",
  reason: "help option is not allowed in parity cases",
});

export const GLOBAL_REFUSED_OPTIONS = Object.freeze([
  HELP_REFUSED,
  Object.freeze({
    long: "--version",
    short: "V",
    code: "disallowed-option",
    reason: "version option is not allowed in parity cases",
  }),
]);

export const REFUSED_COMMANDS = Object.freeze({
  setup: { code: "non-carried-command", reason: 'command "setup" is not carried' },
  update: { code: "non-carried-command", reason: 'command "update" is not carried' },
  uninstall: { code: "non-carried-command", reason: 'command "uninstall" is not carried' },
  sandbox: { code: "non-carried-command", reason: 'command "sandbox" is not carried' },
  dashboard: { code: "non-carried-command", reason: 'command "dashboard" is not carried' },
  sidebar: { code: "non-carried-command", reason: 'command "sidebar" is not carried' },
  docs: { code: "non-carried-command", reason: 'command "docs" is not carried' },
  changelog: { code: "non-carried-command", reason: 'command "changelog" is not carried' },
  claude: { code: "non-carried-command", reason: 'command "claude" is not carried' },
  "host-exec": { code: "non-carried-command", reason: 'command "host-exec" is not carried' },
  "clipboard-read": { code: "non-carried-command", reason: 'command "clipboard-read" is not carried' },
  node: { code: "non-carried-command", reason: 'command "node" is not carried' },
  "set-window-status": { code: "non-carried-command", reason: 'command "set-window-status" is not carried' },
  help: { code: "non-carried-command", reason: 'command "help" is not carried' },
  "config help": { code: "disallowed-subcommand", reason: 'config subcommand "help" is not on the allow-list' },
  "remote login": { code: "disallowed-remote-subcommand", reason: 'remote subcommand "remote login" is not on the allow-list' },
  "remote setup": { code: "disallowed-remote-subcommand", reason: 'remote subcommand "remote setup" is not on the allow-list' },
  "remote help": { code: "disallowed-remote-subcommand", reason: 'remote subcommand "remote help" is not on the allow-list' },
});

export const VALUE_CLASSES = Object.freeze({
  bool: {
    alphabet: "none",
    description: "boolean flag (takes no value)",
  },
  name: {
    alphabet: "name",
    description: "Rule 4 name ([A-Za-z0-9._/-] + {prefix}, starting with [A-Za-z0-9] or {prefix})",
  },
  target: {
    alphabet: "name",
    description: "Rule 4 lane target identifier (refuses raw block: targets)",
  },
  "remote-name": {
    alphabet: "name",
    description: "{host}, local, or Rule 4 safe identifier",
  },
  agent: {
    alphabet: "enum",
    description: "configured stub agent name from ALLOWED_STUB_AGENTS",
  },
  "foreach-matrix": {
    alphabet: "foreach",
    description: "single key:val1,val2 entry using Rule 4 names with stub-only agent values (no semicolons)",
  },
  "branch-template": {
    alphabet: "template",
    description: `Rule 4 branch template ([A-Za-z0-9._/-], {prefix}, and documented {{ ${BRANCH_TEMPLATE_VARIABLES.join("|")} }} placeholders, <= ${BRANCH_TEMPLATE_MAX_LENGTH} bytes)`,
  },
  "pr-ref": {
    alphabet: "pr-ref",
    description: "numeric PR number or https://github.com/<owner>/<repo>/pull/<n> URL",
  },
  forge: {
    alphabet: "enum",
    description: 'fixed list ["github"]',
  },
  "mux-mode": {
    alphabet: "enum",
    description: 'fixed list ["window", "session"]',
  },
  "wait-status": {
    alphabet: "enum",
    description: 'fixed list ["working", "waiting", "done"]',
  },
  "status-list": {
    alphabet: "enum-list",
    description: 'comma-separated members of ["working", "waiting", "done"]',
  },
  "completion-shell": {
    alphabet: "enum",
    description: 'fixed list ["bash", "zsh", "fish", "powershell", "elvish"]',
  },
  "positive-int": {
    alphabet: "int",
    description: "positive base-10 safe integer",
  },
  "repo-config-path": {
    alphabet: "rel-path",
    description: "Rule 4/5 relative path inside temp repository (no links, no .., no empty segments)",
  },
  "prompt-file-path": {
    alphabet: "rel-path",
    description: "Rule 4/5 relative path inside temp repository (validated under Rules 1, 4, 5 + strict frontmatter)",
  },
  "send-file-path": {
    alphabet: "rel-path",
    description: `Rule 4/5 relative path inside temp repository (validated under Rules 1, 4, 5, <= ${FILE_CONTENT_MAX_BYTES} bytes)`,
  },
  "prompt-text": {
    alphabet: "free-text",
    description: `Rule 4 inline prompt text ([A-Za-z0-9._/ ,:-], no leading -, <= ${FREE_TEXT_MAX_LENGTH} bytes)`,
  },
  "send-text": {
    alphabet: "free-text",
    description: `Rule 4 message text ([A-Za-z0-9._/ ,:-], no leading -, <= ${FREE_TEXT_MAX_LENGTH} bytes)`,
  },
  "session-id": {
    alphabet: "name",
    description: "Rule 4 conversation session identifier for --fork=<id>",
  },
  "stub-command": {
    alphabet: "stub-command",
    description: "trailing command after -- invoking only {stub} with closed Rule 4 test program flags",
  },
});

const REMOVE_SCHEMA = Object.freeze({
  options: [
    { long: "--gone", arity: "bool", valueClass: "bool" },
    { long: "--all", arity: "bool", valueClass: "bool" },
    { long: "--force", short: "f", arity: "bool", valueClass: "bool" },
    { long: "--keep-branch", short: "k", arity: "bool", valueClass: "bool" },
  ],
  refusedOptions: [HELP_REFUSED],
  positionals: [{ name: "NAMES", valueClass: "name", optional: true, variadic: true }],
});

const LIST_SCHEMA = Object.freeze({
  options: [
    { long: "--pr", arity: "bool", valueClass: "bool" },
    { long: "--json", arity: "bool", valueClass: "bool" },
    { long: "--all", arity: "bool", valueClass: "bool" },
  ],
  refusedOptions: [HELP_REFUSED],
  positionals: [{ name: "FILTER", valueClass: "name", optional: true, variadic: true }],
});

export const COMMAND_SCHEMAS = Object.freeze({
  add: {
    options: [
      { long: "--pr", arity: "value", valueClass: "pr-ref" },
      { long: "--forge", arity: "value", valueClass: "forge" },
      {
        long: "--auto-name",
        short: "A",
        arity: "bool",
        valueClass: "bool",
        gate: "autoName",
        refusalCode: "program-option-refused",
        refusalReason: "add --auto-name is refused unless auto_name points at the test program",
      },
      { long: "--base", arity: "value", valueClass: "name" },
      { long: "--name", arity: "value", valueClass: "name" },
      { long: "--target-name", arity: "value", valueClass: "name" },
      { long: "--parent-session", arity: "value", valueClass: "name" },
      { long: "--prompt", short: "p", arity: "value", valueClass: "prompt-text" },
      { long: "--prompt-file", short: "P", arity: "value", valueClass: "prompt-file-path" },
      {
        long: "--prompt-editor",
        short: "e",
        arity: "bool",
        valueClass: "bool",
        gate: "promptEditor",
        refusalCode: "program-option-refused",
        refusalReason: "add --prompt-editor is refused unless the editor points at the test program",
      },
      { long: "--prompt-file-only", arity: "bool", valueClass: "bool" },
      { long: "--no-hooks", short: "H", arity: "bool", valueClass: "bool" },
      { long: "--no-file-ops", short: "F", arity: "bool", valueClass: "bool" },
      { long: "--background", short: "b", arity: "bool", valueClass: "bool" },
      { long: "--open-if-exists", short: "o", arity: "bool", valueClass: "bool" },
      { long: "--with-changes", short: "w", arity: "bool", valueClass: "bool" },
      { long: "--include-untracked", short: "u", arity: "bool", valueClass: "bool" },
      { long: "--agent", short: "a", arity: "value", valueClass: "agent" },
      { long: "--count", short: "n", arity: "value", valueClass: "positive-int" },
      { long: "--foreach", arity: "value", valueClass: "foreach-matrix" },
      { long: "--branch-template", arity: "value", valueClass: "branch-template" },
      { long: "--max-concurrent", arity: "value", valueClass: "positive-int" },
      { long: "--remote", arity: "opt-value", valueClass: "remote-name" },
      { long: "--local", arity: "bool", valueClass: "bool" },
      { long: "--layout", short: "l", arity: "value", valueClass: "name" },
      { long: "--continue", short: "c", arity: "bool", valueClass: "bool" },
      { long: "--fork", arity: "opt-equals", valueClass: "session-id" },
      { long: "--wait", short: "W", arity: "bool", valueClass: "bool" },
      { long: "--mode", arity: "value", valueClass: "mux-mode" },
      { long: "--session", short: "s", arity: "bool", valueClass: "bool" },
      { long: "--dry-run", arity: "bool", valueClass: "bool" },
      { long: "--headless", arity: "bool", valueClass: "bool" },
      { long: "--json", arity: "bool", valueClass: "bool" },
      { long: "--config", arity: "value", valueClass: "repo-config-path" },
    ],
    refusedOptions: [
      {
        long: "--sandbox",
        short: "S",
        code: "sandbox-refused",
        reason: "add --sandbox is unconditionally refused in parity runs",
      },
      {
        long: "--no-pane-cmds",
        short: "C",
        code: "disallowed-option",
        reason: "add --no-pane-cmds is refused because it leaves a bare shell in panes",
      },
      {
        long: "--patch",
        code: "disallowed-option",
        reason: "add --patch is refused because it opens an interactive git editor",
      },
      HELP_REFUSED,
    ],
    positionals: [{ name: "BRANCH_NAME", valueClass: "name", optional: true }],
  },
  open: {
    options: [
      { long: "--background", short: "b", arity: "bool", valueClass: "bool" },
      { long: "--run-hooks", arity: "bool", valueClass: "bool" },
      { long: "--force-files", arity: "bool", valueClass: "bool" },
      { long: "--new", short: "n", arity: "bool", valueClass: "bool" },
      { long: "--mode", arity: "value", valueClass: "mux-mode" },
      { long: "--session", short: "s", arity: "bool", valueClass: "bool" },
      { long: "--target-name", arity: "value", valueClass: "name" },
      { long: "--parent-session", arity: "value", valueClass: "name" },
      { long: "--continue", short: "c", arity: "bool", valueClass: "bool" },
      { long: "--prompt", short: "p", arity: "value", valueClass: "prompt-text" },
      { long: "--prompt-file", short: "P", arity: "value", valueClass: "prompt-file-path" },
      {
        long: "--prompt-editor",
        short: "e",
        arity: "bool",
        valueClass: "bool",
        gate: "promptEditor",
        refusalCode: "program-option-refused",
        refusalReason: "open --prompt-editor is refused unless the editor points at the test program",
      },
      { long: "--prompt-file-only", arity: "bool", valueClass: "bool" },
      { long: "--config", arity: "value", valueClass: "repo-config-path" },
    ],
    refusedOptions: [HELP_REFUSED],
    positionals: [{ name: "NAMES", valueClass: "name", optional: true, variadic: true }],
  },
  close: {
    options: [],
    refusedOptions: [HELP_REFUSED],
    positionals: [{ name: "NAME", valueClass: "name", optional: true }],
  },
  resurrect: {
    options: [{ long: "--dry-run", arity: "bool", valueClass: "bool" }],
    refusedOptions: [HELP_REFUSED],
    positionals: [],
  },
  merge: {
    options: [
      { long: "--into", arity: "value", valueClass: "name" },
      { long: "--ignore-uncommitted", arity: "bool", valueClass: "bool" },
      { long: "--rebase", arity: "bool", valueClass: "bool" },
      { long: "--squash", arity: "bool", valueClass: "bool" },
      { long: "--keep", short: "k", arity: "bool", valueClass: "bool" },
      { long: "--cleanup", arity: "bool", valueClass: "bool" },
      { long: "--no-verify", short: "n", arity: "bool", valueClass: "bool" },
      { long: "--no-hooks", arity: "bool", valueClass: "bool" },
    ],
    refusedOptions: [
      {
        long: "--notification",
        code: "disallowed-option",
        reason: "merge --notification is refused because it invokes system notification programs",
      },
      HELP_REFUSED,
    ],
    positionals: [{ name: "NAME", valueClass: "name", optional: true }],
  },
  rebase: {
    options: [],
    refusedOptions: [HELP_REFUSED],
    positionals: [{ name: "NAME", valueClass: "name", optional: true }],
  },
  rename: {
    options: [{ long: "--branch", short: "b", arity: "bool", valueClass: "bool" }],
    refusedOptions: [HELP_REFUSED],
    positionals: [
      { name: "OLD_OR_NEW_NAME", helpToken: "NAMES", valueClass: "name", optional: true },
      { name: "NEW_NAME", helpToken: "NAMES", valueClass: "name", optional: true },
    ],
  },
  remove: REMOVE_SCHEMA,
  rm: REMOVE_SCHEMA,
  list: LIST_SCHEMA,
  ls: LIST_SCHEMA,
  path: {
    options: [],
    refusedOptions: [HELP_REFUSED],
    positionals: [{ name: "NAME", valueClass: "name", optional: true }],
  },
  "sync-files": {
    options: [{ long: "--all", arity: "bool", valueClass: "bool" }],
    refusedOptions: [HELP_REFUSED],
    positionals: [],
  },
  status: {
    options: [
      { long: "--json", arity: "bool", valueClass: "bool" },
      { long: "--all", arity: "bool", valueClass: "bool" },
      { long: "--git", arity: "bool", valueClass: "bool" },
    ],
    refusedOptions: [HELP_REFUSED],
    positionals: [{ name: "WORKTREES", valueClass: "target", optional: true, variadic: true }],
  },
  send: {
    options: [
      { long: "--file", short: "f", arity: "value", valueClass: "send-file-path" },
      { long: "--wait", arity: "bool", valueClass: "bool" },
      { long: "--until", arity: "value", valueClass: "status-list" },
      { long: "--timeout", arity: "value", valueClass: "positive-int" },
    ],
    refusedOptions: [HELP_REFUSED],
    positionals: [
      { name: "NAME", valueClass: "target", optional: true },
      { name: "TEXT", valueClass: "send-text", optional: true },
    ],
  },
  capture: {
    options: [{ long: "--lines", short: "n", arity: "value", valueClass: "positive-int" }],
    refusedOptions: [HELP_REFUSED],
    positionals: [{ name: "NAME", valueClass: "target", optional: true }],
  },
  wait: {
    options: [
      { long: "--status", arity: "value", valueClass: "wait-status" },
      { long: "--timeout", arity: "value", valueClass: "positive-int" },
      { long: "--any", arity: "bool", valueClass: "bool" },
    ],
    refusedOptions: [HELP_REFUSED],
    positionals: [{ name: "WORKTREES", valueClass: "target", optional: true, variadic: true }],
  },
  run: {
    options: [
      { long: "--background", short: "b", arity: "bool", valueClass: "bool" },
      { long: "--keep", arity: "bool", valueClass: "bool" },
      { long: "--timeout", arity: "value", valueClass: "positive-int" },
    ],
    refusedOptions: [HELP_REFUSED],
    positionals: [{ name: "NAME", valueClass: "target", optional: true }],
    afterSep: { name: "COMMAND", valueClass: "stub-command", required: true },
  },
  "reap-agents": {
    options: [
      { long: "--hours", arity: "value", valueClass: "positive-int" },
      { long: "--force", short: "f", arity: "bool", valueClass: "bool", laneOnly: true },
    ],
    refusedOptions: [HELP_REFUSED],
    positionals: [],
  },
  shell: {
    options: [{ long: "--host", arity: "bool", valueClass: "bool" }],
    refusedOptions: [HELP_REFUSED],
    positionals: [{ name: "NAME", valueClass: "target", optional: true }],
  },
  init: {
    options: [],
    refusedOptions: [HELP_REFUSED],
    positionals: [],
  },
  completions: {
    options: [],
    refusedOptions: [HELP_REFUSED],
    positionals: [{ name: "SHELL", valueClass: "completion-shell", required: true }],
  },
  "config path": {
    options: [],
    refusedOptions: [HELP_REFUSED],
    positionals: [],
  },
  "config reference": {
    options: [],
    refusedOptions: [HELP_REFUSED],
    positionals: [],
  },
  "config edit": {
    options: [],
    refusedOptions: [HELP_REFUSED],
    positionals: [],
    gate: "configEdit",
    refusalCode: "program-option-refused",
    refusalReason: "config edit is refused unless EDITOR points at the test program",
  },
  remote: {
    options: [],
    refusedOptions: [HELP_REFUSED],
    positionals: [],
  },
  "remote list": {
    options: [{ long: "--json", arity: "bool", valueClass: "bool" }],
    refusedOptions: [HELP_REFUSED],
    positionals: [],
  },
  "remote logs": {
    options: [],
    refusedOptions: [HELP_REFUSED],
    positionals: [
      { name: "NAME", valueClass: "remote-name", optional: true },
      { name: "REQUEST", valueClass: "name", optional: true },
    ],
  },
  "remote doctor": {
    options: [],
    refusedOptions: [HELP_REFUSED],
    positionals: [{ name: "NAME", valueClass: "remote-name", optional: true }],
  },
  "remote pull": {
    options: [{ long: "--no-hooks", arity: "bool", valueClass: "bool" }],
    refusedOptions: [HELP_REFUSED],
    positionals: [{ name: "HANDLE", valueClass: "name", optional: true }],
  },
  "remote gc": {
    options: [
      { long: "--dry-run", arity: "bool", valueClass: "bool" },
      { long: "--force", arity: "bool", valueClass: "bool" },
    ],
    refusedOptions: [HELP_REFUSED],
    positionals: [{ name: "NAME", valueClass: "remote-name", optional: true }],
  },
});

export function generateCommandInventory() {
  const rows = [];
  for (const [cmd, schema] of Object.entries(COMMAND_SCHEMAS)) {
    for (const opt of schema.options) {
      rows.push({
        command: cmd,
        kind: "option",
        token: opt.short ? `-${opt.short}, ${opt.long}` : opt.long,
        status: opt.gate ? `gated (${opt.gate})` : opt.laneOnly ? "lane-only" : "allowed",
        valueClass: opt.valueClass,
        refusalCode: opt.refusalCode ?? null,
      });
    }
    for (const opt of schema.refusedOptions) {
      rows.push({
        command: cmd,
        kind: "option",
        token: opt.short ? `-${opt.short}, ${opt.long}` : opt.long,
        status: "refused",
        valueClass: null,
        refusalCode: opt.code,
      });
    }
    for (const pos of schema.positionals) {
      rows.push({
        command: cmd,
        kind: "positional",
        token: pos.variadic ? `${pos.name}...` : pos.name,
        status: "allowed",
        valueClass: pos.valueClass,
        refusalCode: null,
      });
    }
    if (schema.afterSep) {
      rows.push({
        command: cmd,
        kind: "after-sep",
        token: `-- ${schema.afterSep.name}`,
        status: "allowed",
        valueClass: schema.afterSep.valueClass,
        refusalCode: null,
      });
    }
  }
  for (const [cmd, info] of Object.entries(REFUSED_COMMANDS)) {
    rows.push({
      command: cmd,
      kind: "command",
      token: cmd,
      status: "refused",
      valueClass: null,
      refusalCode: info.code,
    });
  }
  return rows;
}

export class ParityRefusalError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ParityRefusalError";
    this.code = code;
  }
}

const FRONTMATTER_MAX_DEPTH = 8;

const FRONTMATTER_RESERVED_KEYWORDS = new Set([
  "true",
  "false",
  "null",
  "yes",
  "no",
  "on",
  "off",
  "y",
  "n",
  "~",
  ".inf",
  "-.inf",
  "+.inf",
  ".nan",
]);

const FRONTMATTER_DOUBLE_QUOTED_INNER_RE = /^[\x20-\x21\x23-\x5B\x5D-\x7E]*$/;
const FRONTMATTER_SINGLE_QUOTED_INNER_RE = /^[\x20-\x26\x28-\x7E]*$/;
const FRONTMATTER_PLAIN_KEY_RE = /^[A-Za-z_][A-Za-z0-9._-]*$/;
const FRONTMATTER_INT_RE = /^(?:0|-?[1-9][0-9]*)$/;
const FRONTMATTER_PLAIN_STRING_RE = /^(?:[A-Za-z0-9_]|-[A-Za-z_])[A-Za-z0-9._/ -]*$/;
const FRONTMATTER_AMBIGUOUS_NUM_RE =
  /^(?:-?0[0-9xXoObB]|-?[0-9][0-9_]*\.[0-9_]*$|-?[0-9]+_[0-9_]+$|-?[0-9][0-9_]*(?:\.[0-9_]*)?[eE][+-]?[0-9_]+$)/;

export function assertPrintableAscii(
  value,
  label = "value",
  { allowNewline = false, code = "disallowed-character" } = {},
) {
  if (typeof value !== "string") {
    throw new ParityRefusalError(code, `${label}: expected a string`);
  }
  for (let i = 0; i < value.length; i += 1) {
    const b = value.charCodeAt(i);
    if (b >= 0x20 && b <= 0x7e) continue;
    if (allowNewline && b === 0x0a) continue;
    throw new ParityRefusalError(
      code,
      `${label}: contains disallowed byte U+${b.toString(16).toUpperCase().padStart(4, "0")} (allowed: ${allowNewline ? "0x20-0x7E and 0x0A" : "0x20-0x7E"})`,
    );
  }
}

export function assertPrintableAsciiBuffer(
  buf,
  label = "file",
  { allowNewline = true, maxBytes = FILE_CONTENT_MAX_BYTES, code = "disallowed-character" } = {},
) {
  if (!(buf instanceof Uint8Array)) {
    throw new ParityRefusalError(code, `${label}: expected byte buffer`);
  }
  for (let i = 0; i < buf.length; i += 1) {
    const b = buf[i];
    if (b >= 0x20 && b <= 0x7e) continue;
    if (allowNewline && b === 0x0a) continue;
    throw new ParityRefusalError(
      code,
      `${label}: contains disallowed byte 0x${b.toString(16).toUpperCase().padStart(2, "0")} (allowed: ${allowNewline ? "0x20-0x7E and 0x0A" : "0x20-0x7E"})`,
    );
  }
  if (maxBytes !== null && buf.length > maxBytes) {
    throw new ParityRefusalError(
      "text-too-long",
      `${label}: content exceeds maximum length (${buf.length} > ${maxBytes} bytes)`,
    );
  }
}

function hasEdgeSpace(str) {
  return str.length > 0 && (str[0] === " " || str[str.length - 1] === " ");
}

const UTF8_FATAL_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function assertNoForbiddenYamlChars(text, filePath) {
  for (let i = 0; i < text.length; i += 1) {
    const b = text.charCodeAt(i);
    if (b === 0x0a) continue;
    if (b >= 0xd800 && b <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
        continue;
      }
      throw new ParityRefusalError(
        "disallowed-character",
        `${filePath}: contains lone UTF-16 surrogate U+${b.toString(16).toUpperCase().padStart(4, "0")}`,
      );
    }
    if (
      b < 0x20 ||
      b === 0x7f ||
      (b >= 0x80 && b <= 0x9f) ||
      (b >= 0xdc00 && b <= 0xdfff) ||
      b === 0x2028 ||
      b === 0x2029 ||
      b === 0xfeff
    ) {
      throw new ParityRefusalError(
        "disallowed-character",
        `${filePath}: contains disallowed byte U+${b.toString(16).toUpperCase().padStart(4, "0")}`,
      );
    }
  }
}

function decodeAndValidateProjectYaml(input, filePath, errorCode) {
  let text;
  if (input instanceof Uint8Array) {
    try {
      text = UTF8_FATAL_DECODER.decode(input);
    } catch {
      throw new ParityRefusalError(
        "disallowed-character",
        `${filePath}: contains invalid UTF-8 byte sequence`,
      );
    }
  } else if (typeof input === "string") {
    text = input;
  } else {
    throw new ParityRefusalError(errorCode, `${filePath}: YAML content must be a string or byte buffer`);
  }

  assertNoForbiddenYamlChars(text, filePath);
  const allEmptyOrComment = text.split("\n").every((line) => /^ *(?:#.*)?$/.test(line));
  if (allEmptyOrComment) {
    return { empty: true, text };
  }

  if (input instanceof Uint8Array) {
    assertPrintableAsciiBuffer(input, filePath, { allowNewline: true, maxBytes: null });
  } else {
    assertPrintableAscii(text, filePath, { allowNewline: true });
  }
  return { empty: false, text };
}

export function assertSafePromptText(content, filePath = "<prompt-file>") {
  assertPrintableAscii(content, filePath, { allowNewline: true, code: "disallowed-character" });
  if (content.length > FILE_CONTENT_MAX_BYTES) {
    throw new ParityRefusalError(
      "text-too-long",
      `${filePath}: prompt content exceeds maximum length (${content.length} > ${FILE_CONTENT_MAX_BYTES} bytes)`,
    );
  }
}

export function isSafeFreeText(value, { allowNewline = false } = {}) {
  if (typeof value !== "string" || value.length === 0) return false;
  if (value[0] === "-") return false;
  return allowNewline ? SAFE_FREE_TEXT_MULTILINE_RE.test(value) : SAFE_FREE_TEXT_RE.test(value);
}

export function assertSafeSendContent(
  content,
  filePath = "<send-file>",
  { allowNewline = false, maxLength = allowNewline ? FILE_CONTENT_MAX_BYTES : FREE_TEXT_MAX_LENGTH } = {},
) {
  assertPrintableAscii(content, filePath, { allowNewline, code: "disallowed-character" });
  if (content.length > maxLength) {
    throw new ParityRefusalError(
      "text-too-long",
      `${filePath}: send content exceeds maximum length (${content.length} > ${maxLength} bytes)`,
    );
  }
  if (content.length > 0 && !isSafeFreeText(content, { allowNewline })) {
    throw new ParityRefusalError(
      "disallowed-character",
      `${filePath}: send content must use only Rule 4 free-text characters and must not start with "-"`,
    );
  }
}

export function parseYamlStrict(input, filePath = "<yaml>", errorCode = "invalid-project-config") {
  const parser = globalThis.Bun?.YAML?.parse;
  if (typeof parser !== "function") {
    throw new ParityRefusalError(
      "yaml-parser-unavailable",
      `cannot validate ${filePath}: Bun.YAML.parse is unavailable`,
    );
  }
  const { empty, text } = decodeAndValidateProjectYaml(input, filePath, errorCode);
  if (empty) return null;

  const isFrontmatter = errorCode === "invalid-prompt-frontmatter";
  if (!isFrontmatter) {
    const nonCommentLines = text.split("\n").filter((line) => !/^ *(?:#.*)?$/.test(line));
    if (
      nonCommentLines.length === 1 &&
      (nonCommentLines[0] === "---" || nonCommentLines[0] === "~" || nonCommentLines[0] === "null")
    ) {
      return null;
    }
  }

  const strictParsed = parseStrictYamlDocument(text, {
    filePath,
    errorCode,
    mode: isFrontmatter ? "frontmatter" : "project",
  });

  let bunParsed;
  try {
    bunParsed = parser(text);
  } catch (err) {
    throw new ParityRefusalError(
      errorCode,
      `${filePath}: failed to parse YAML: ${err?.message ?? String(err)}`,
    );
  }
  const normalizedBun = bunParsed === undefined ? null : bunParsed;
  if (!deepEqualYaml(strictParsed, normalizedBun)) {
    throw new ParityRefusalError(
      errorCode,
      `${filePath}: YAML failed strict parser agreement check`,
    );
  }
  return strictParsed;
}

function splitPromptFrontmatterAndBody(content, filePath = "<prompt-file>") {
  if (typeof content !== "string") return { yamlText: null, body: "" };
  assertPrintableAscii(content, filePath, { allowNewline: true, code: "disallowed-character" });
  const lines = content.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  if (lines.length === 0) return { yamlText: null, body: content };
  if (lines[0] !== "---") {
    if (/^ +--- *$|^--- +$/.test(lines[0])) {
      throw new ParityRefusalError(
        "invalid-prompt-frontmatter",
        `${filePath}: padded frontmatter opening fence is refused`,
      );
    }
    return { yamlText: null, body: content };
  }
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line === "---" || line === "...") {
      return {
        yamlText: lines.slice(1, i).join("\n"),
        body: lines.slice(i + 1).join("\n"),
      };
    }
    if (/^ +(?:---|\.\.\.) *$|^(?:---|\.\.\.) +$/.test(line)) {
      throw new ParityRefusalError(
        "invalid-prompt-frontmatter",
        `${filePath}: padded frontmatter closing fence is refused`,
      );
    }
  }
  return { yamlText: null, body: content };
}

export function splitPromptFrontmatter(content, filePath = "<prompt-file>") {
  return splitPromptFrontmatterAndBody(content, filePath).yamlText;
}

function stripStrictYamlLineComment(line, ctx) {
  let quote = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote === '"') {
      if (ch === "\\") {
        throw new ParityRefusalError(
          ctx.errorCode,
          `${ctx.filePath}: double-quoted escape sequences are not allowed in ${ctx.label}`,
        );
      }
      if (ch === '"') quote = null;
    } else if (quote === "'") {
      if (ch === "'") quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#" && (i === 0 || line[i - 1] === " ")) {
      return line.slice(0, i);
    }
  }
  if (quote !== null) {
    throw new ParityRefusalError(
      ctx.errorCode,
      `${ctx.filePath}: unclosed or multiline quoted string in ${ctx.label}`,
    );
  }
  return line;
}

function defineOwnField(obj, key, value) {
  Object.defineProperty(obj, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function skipStrictYamlSpaces(str, pos) {
  let i = pos;
  while (i < str.length && str[i] === " ") i += 1;
  return i;
}

function parseStrictYamlDoubleQuoted(str, pos, ctx) {
  let i = pos + 1;
  while (i < str.length && str[i] !== '"') {
    if (str[i] === "\\") {
      throw new ParityRefusalError(
        ctx.errorCode,
        `${ctx.filePath}: double-quoted escape sequences are not allowed in ${ctx.label}`,
      );
    }
    i += 1;
  }
  if (i >= str.length) {
    throw new ParityRefusalError(
      ctx.errorCode,
      `${ctx.filePath}: unclosed double-quoted string in ${ctx.label}`,
    );
  }
  const inner = str.slice(pos + 1, i);
  if (!FRONTMATTER_DOUBLE_QUOTED_INNER_RE.test(inner)) {
    throw new ParityRefusalError(
      ctx.errorCode,
      `${ctx.filePath}: disallowed character in double-quoted string in ${ctx.label}`,
    );
  }
  return { value: inner, pos: i + 1 };
}

function parseStrictYamlSingleQuoted(str, pos, ctx) {
  const i = str.indexOf("'", pos + 1);
  if (i === -1) {
    throw new ParityRefusalError(
      ctx.errorCode,
      `${ctx.filePath}: unclosed single-quoted string in ${ctx.label}`,
    );
  }
  const inner = str.slice(pos + 1, i);
  if (!FRONTMATTER_SINGLE_QUOTED_INNER_RE.test(inner)) {
    throw new ParityRefusalError(
      ctx.errorCode,
      `${ctx.filePath}: disallowed character in single-quoted string in ${ctx.label}`,
    );
  }
  return { value: inner, pos: i + 1 };
}

function assertNoMergeKey(key, ctx) {
  if (key === "<<") {
    throw new ParityRefusalError(
      ctx.errorCode,
      `${ctx.filePath}: YAML merge key "<<" is not allowed in ${ctx.label}`,
    );
  }
}

function validateStrictYamlPlainKey(rawKey, ctx) {
  assertNoMergeKey(rawKey, ctx);
  if (
    !FRONTMATTER_PLAIN_KEY_RE.test(rawKey) ||
    FRONTMATTER_RESERVED_KEYWORDS.has(rawKey.toLowerCase())
  ) {
    throw new ParityRefusalError(
      ctx.errorCode,
      `${ctx.filePath}: disallowed key "${rawKey}" in ${ctx.label}`,
    );
  }
  return rawKey;
}

const PROJECT_YAML_INDICATOR_START_RE = /^[&*!|>%@`{}\[\],#?:'"]/;

function parseStrictYamlPlainScalar(raw, ctx, { inFlow = false } = {}) {
  if (raw.length === 0) {
    throw new ParityRefusalError(
      ctx.errorCode,
      `${ctx.filePath}: empty scalar in ${ctx.label}`,
    );
  }
  if (FRONTMATTER_INT_RE.test(raw)) {
    const num = Number(raw);
    if (!Number.isSafeInteger(num)) {
      throw new ParityRefusalError(
        ctx.errorCode,
        `${ctx.filePath}: integer "${raw}" out of safe range in ${ctx.label}`,
      );
    }
    return num;
  }
  if (raw === "true") return true;
  if (raw === "false") return false;
  if (raw === "null") return null;
  if (
    FRONTMATTER_RESERVED_KEYWORDS.has(raw.toLowerCase()) ||
    FRONTMATTER_AMBIGUOUS_NUM_RE.test(raw)
  ) {
    throw new ParityRefusalError(
      ctx.errorCode,
      `${ctx.filePath}: disallowed plain scalar "${raw}" in ${ctx.label}`,
    );
  }
  if (ctx.mode === "frontmatter") {
    if (!FRONTMATTER_PLAIN_STRING_RE.test(raw)) {
      throw new ParityRefusalError(
        ctx.errorCode,
        `${ctx.filePath}: disallowed plain scalar "${raw}" in ${ctx.label}`,
      );
    }
    return raw;
  }
  if (
    PROJECT_YAML_INDICATOR_START_RE.test(raw) ||
    raw === "-" ||
    raw.startsWith("- ") ||
    raw === "<<" ||
    raw === "---" ||
    raw === "..." ||
    raw.includes(": ") ||
    raw.endsWith(":") ||
    raw.includes(" #") ||
    (inFlow && /[,\[\]{}]/.test(raw))
  ) {
    throw new ParityRefusalError(
      ctx.errorCode,
      `${ctx.filePath}: disallowed plain scalar "${raw}" in ${ctx.label}`,
    );
  }
  return raw;
}

function parseStrictYamlFlowValue(str, startPos, depth, ctx, { inFlow = false } = {}) {
  if (depth > FRONTMATTER_MAX_DEPTH) {
    throw new ParityRefusalError(
      ctx.errorCode,
      `${ctx.filePath}: ${ctx.label} exceeds max nesting depth (${FRONTMATTER_MAX_DEPTH})`,
    );
  }
  const pos = skipStrictYamlSpaces(str, startPos);
  if (pos >= str.length) {
    throw new ParityRefusalError(
      ctx.errorCode,
      `${ctx.filePath}: unexpected end of value in ${ctx.label}`,
    );
  }
  const ch = str[pos];
  if (ch === "{") return parseStrictYamlFlowMapping(str, pos, depth, ctx);
  if (ch === "[") return parseStrictYamlFlowSequence(str, pos, depth, ctx);
  if (ch === '"') return parseStrictYamlDoubleQuoted(str, pos, ctx);
  if (ch === "'") return parseStrictYamlSingleQuoted(str, pos, ctx);

  let end = pos;
  while (end < str.length && (!inFlow || (str[end] !== "," && str[end] !== "]" && str[end] !== "}"))) {
    end += 1;
  }
  const raw = str.slice(pos, end).replace(/ +$/g, "");
  return { value: parseStrictYamlPlainScalar(raw, ctx, { inFlow }), pos: end };
}

function parseStrictYamlFlowSequence(str, startPos, depth, ctx) {
  if (depth + 1 > FRONTMATTER_MAX_DEPTH) {
    throw new ParityRefusalError(
      ctx.errorCode,
      `${ctx.filePath}: ${ctx.label} exceeds max nesting depth (${FRONTMATTER_MAX_DEPTH})`,
    );
  }
  let pos = skipStrictYamlSpaces(str, startPos + 1);
  const result = [];
  if (pos < str.length && str[pos] === "]") {
    return { value: result, pos: pos + 1 };
  }
  while (pos < str.length) {
    const item = parseStrictYamlFlowValue(str, pos, depth + 1, ctx, { inFlow: true });
    result.push(item.value);
    pos = skipStrictYamlSpaces(str, item.pos);
    if (pos >= str.length) {
      throw new ParityRefusalError(
        ctx.errorCode,
        `${ctx.filePath}: unclosed flow sequence in ${ctx.label}`,
      );
    }
    if (str[pos] === "]") {
      return { value: result, pos: pos + 1 };
    }
    if (str[pos] === ",") {
      pos = skipStrictYamlSpaces(str, pos + 1);
      if (pos >= str.length || str[pos] === "]" || str[pos] === ",") {
        throw new ParityRefusalError(
          ctx.errorCode,
          `${ctx.filePath}: trailing comma or empty element in ${ctx.label} flow sequence`,
        );
      }
      continue;
    }
    throw new ParityRefusalError(
      ctx.errorCode,
      `${ctx.filePath}: unexpected token "${str[pos]}" in ${ctx.label} flow sequence`,
    );
  }
  throw new ParityRefusalError(
    ctx.errorCode,
    `${ctx.filePath}: unclosed flow sequence in ${ctx.label}`,
  );
}

function parseStrictYamlFlowMapping(str, startPos, depth, ctx) {
  if (depth + 1 > FRONTMATTER_MAX_DEPTH) {
    throw new ParityRefusalError(
      ctx.errorCode,
      `${ctx.filePath}: ${ctx.label} exceeds max nesting depth (${FRONTMATTER_MAX_DEPTH})`,
    );
  }
  let pos = skipStrictYamlSpaces(str, startPos + 1);
  const obj = {};
  const seenKeys = new Set();
  if (pos < str.length && str[pos] === "}") {
    return { value: obj, pos: pos + 1 };
  }
  while (pos < str.length) {
    let key;
    let quoted = false;
    if (str[pos] === '"') {
      const q = parseStrictYamlDoubleQuoted(str, pos, ctx);
      key = q.value;
      assertNoMergeKey(key, ctx);
      pos = q.pos;
      quoted = true;
    } else if (str[pos] === "'") {
      const q = parseStrictYamlSingleQuoted(str, pos, ctx);
      key = q.value;
      assertNoMergeKey(key, ctx);
      pos = q.pos;
      quoted = true;
    } else {
      let end = pos;
      while (
        end < str.length &&
        str[end] !== ":" &&
        str[end] !== " " &&
        str[end] !== "," &&
        str[end] !== "}"
      ) {
        end += 1;
      }
      key = validateStrictYamlPlainKey(str.slice(pos, end), ctx);
      pos = end;
    }
    pos = skipStrictYamlSpaces(str, pos);
    if (pos >= str.length || str[pos] !== ":") {
      throw new ParityRefusalError(
        ctx.errorCode,
        `${ctx.filePath}: expected ":" after key "${key}" in ${ctx.label} flow mapping`,
      );
    }
    pos += 1;
    if (!quoted) {
      if (pos >= str.length || str[pos] !== " ") {
        throw new ParityRefusalError(
          ctx.errorCode,
          `${ctx.filePath}: unquoted key "${key}" requires space after ":" in ${ctx.label} flow mapping`,
        );
      }
    }
    if (seenKeys.has(key)) {
      throw new ParityRefusalError(
        ctx.errorCode,
        `${ctx.filePath}: duplicate key "${key}" in ${ctx.label}`,
      );
    }
    seenKeys.add(key);

    const val = parseStrictYamlFlowValue(str, pos, depth + 1, ctx, { inFlow: true });
    defineOwnField(obj, key, val.value);
    pos = skipStrictYamlSpaces(str, val.pos);
    if (pos >= str.length) {
      throw new ParityRefusalError(
        ctx.errorCode,
        `${ctx.filePath}: unclosed flow mapping in ${ctx.label}`,
      );
    }
    if (str[pos] === "}") {
      return { value: obj, pos: pos + 1 };
    }
    if (str[pos] === ",") {
      pos = skipStrictYamlSpaces(str, pos + 1);
      if (pos >= str.length || str[pos] === "}" || str[pos] === ",") {
        throw new ParityRefusalError(
          ctx.errorCode,
          `${ctx.filePath}: trailing comma or empty entry in ${ctx.label} flow mapping`,
        );
      }
      continue;
    }
    throw new ParityRefusalError(
      ctx.errorCode,
      `${ctx.filePath}: unexpected token "${str[pos]}" in ${ctx.label} flow mapping`,
    );
  }
  throw new ParityRefusalError(
    ctx.errorCode,
    `${ctx.filePath}: unclosed flow mapping in ${ctx.label}`,
  );
}

function isBlockMappingStart(text) {
  if (text.length === 0) return false;
  if (text[0] === "{" || text[0] === "[" || text[0] === "-") return false;
  if (text[0] === '"') {
    let i = 1;
    while (i < text.length && text[i] !== '"') {
      if (text[i] === "\\") return false;
      i += 1;
    }
    const colon = i + 1;
    return i < text.length && colon < text.length && text[colon] === ":" && (colon + 1 === text.length || text[colon + 1] === " ");
  }
  if (text[0] === "'") {
    const end = text.indexOf("'", 1);
    if (end === -1) return false;
    const colon = end + 1;
    return colon < text.length && text[colon] === ":" && (colon + 1 === text.length || text[colon + 1] === " ");
  }
  const colonIdx = text.indexOf(":");
  if (colonIdx <= 0) return false;
  if (colonIdx + 1 !== text.length && text[colonIdx + 1] !== " ") return false;
  const before = text.slice(0, colonIdx);
  return !/[\s"'[\]{}]/.test(before);
}

function parseStrictYamlBlockKeyLine(text, ctx) {
  let key;
  let colonIdx;
  if (text[0] === '"') {
    const q = parseStrictYamlDoubleQuoted(text, 0, ctx);
    key = q.value;
    assertNoMergeKey(key, ctx);
    colonIdx = q.pos;
  } else if (text[0] === "'") {
    const q = parseStrictYamlSingleQuoted(text, 0, ctx);
    key = q.value;
    assertNoMergeKey(key, ctx);
    colonIdx = q.pos;
  } else {
    colonIdx = text.indexOf(":");
    if (colonIdx <= 0) {
      throw new ParityRefusalError(
        ctx.errorCode,
        `${ctx.filePath}: expected mapping key in ${ctx.label}`,
      );
    }
    key = validateStrictYamlPlainKey(text.slice(0, colonIdx), ctx);
  }

  if (colonIdx >= text.length || text[colonIdx] !== ":") {
    throw new ParityRefusalError(
      ctx.errorCode,
      `${ctx.filePath}: expected ":" immediately after key "${key}" in ${ctx.label}`,
    );
  }
  const afterColon = colonIdx + 1;
  if (afterColon === text.length) {
    return { key, rest: "" };
  }
  if (text[afterColon] !== " ") {
    throw new ParityRefusalError(
      ctx.errorCode,
      `${ctx.filePath}: key "${key}" requires space or newline after ":" in ${ctx.label}`,
    );
  }
  return { key, rest: text.slice(skipStrictYamlSpaces(text, afterColon + 1)) };
}

function parseStrictYamlBlockSequence(lines, startIdx, seqIndent, depth, ctx) {
  if (depth > FRONTMATTER_MAX_DEPTH) {
    throw new ParityRefusalError(
      ctx.errorCode,
      `${ctx.filePath}: ${ctx.label} exceeds max nesting depth (${FRONTMATTER_MAX_DEPTH})`,
    );
  }
  const arr = [];
  let idx = startIdx;
  while (idx < lines.length) {
    const line = lines[idx];
    if (line.indent < seqIndent) break;
    if (line.indent > seqIndent) {
      throw new ParityRefusalError(
        ctx.errorCode,
        `${ctx.filePath}: unexpected indentation in ${ctx.label} sequence`,
      );
    }
    if (line.text !== "-" && !line.text.startsWith("- ")) {
      break;
    }
    const itemStartOffset = line.text === "-" ? line.text.length : skipStrictYamlSpaces(line.text, 2);
    const itemRest = line.text.slice(itemStartOffset);
    if (itemRest.length > 0 && ctx.mode === "project" && isBlockMappingStart(itemRest)) {
      const itemCol = seqIndent + itemStartOffset;
      const nested = parseStrictYamlBlockMapping(
        lines,
        idx,
        itemCol,
        depth + 1,
        ctx,
        { indent: itemCol, text: itemRest },
      );
      arr.push(nested.value);
      idx = nested.nextIdx;
      continue;
    }
    idx += 1;
    if (itemRest.length > 0) {
      const parsedVal = parseStrictYamlFlowValue(itemRest, 0, depth + 1, ctx);
      if (skipStrictYamlSpaces(itemRest, parsedVal.pos) !== itemRest.length) {
        throw new ParityRefusalError(
          ctx.errorCode,
          `${ctx.filePath}: unexpected trailing tokens in ${ctx.label} sequence item`,
        );
      }
      if (idx < lines.length && lines[idx].indent > seqIndent) {
        throw new ParityRefusalError(
          ctx.errorCode,
          `${ctx.filePath}: multiline sequence item is not allowed in ${ctx.label}`,
        );
      }
      arr.push(parsedVal.value);
    } else if (idx < lines.length && lines[idx].indent > seqIndent) {
      const childIndent = lines[idx].indent;
      const nested =
        lines[idx].text === "-" || lines[idx].text.startsWith("- ")
          ? parseStrictYamlBlockSequence(lines, idx, childIndent, depth + 1, ctx)
          : parseStrictYamlBlockMapping(lines, idx, childIndent, depth + 1, ctx);
      arr.push(nested.value);
      idx = nested.nextIdx;
    } else {
      arr.push(null);
    }
  }
  if (arr.length === 0) {
    throw new ParityRefusalError(
      ctx.errorCode,
      `${ctx.filePath}: empty block sequence in ${ctx.label}`,
    );
  }
  return { value: arr, nextIdx: idx };
}

function parseStrictYamlBlockMapping(lines, startIdx, baseIndent, depth, ctx, firstLineOverride = null) {
  if (depth > FRONTMATTER_MAX_DEPTH) {
    throw new ParityRefusalError(
      ctx.errorCode,
      `${ctx.filePath}: ${ctx.label} exceeds max nesting depth (${FRONTMATTER_MAX_DEPTH})`,
    );
  }
  const obj = {};
  const seenKeys = new Set();
  let idx = startIdx;
  let pendingFirst = firstLineOverride;
  while (idx < lines.length) {
    const line = pendingFirst ?? lines[idx];
    pendingFirst = null;
    if (line.indent < baseIndent) break;
    if (line.indent > baseIndent) {
      throw new ParityRefusalError(
        ctx.errorCode,
        `${ctx.filePath}: unexpected indentation in ${ctx.label}`,
      );
    }
    const { key, rest } = parseStrictYamlBlockKeyLine(line.text, ctx);
    if (seenKeys.has(key)) {
      throw new ParityRefusalError(
        ctx.errorCode,
        `${ctx.filePath}: duplicate key "${key}" in ${ctx.label}`,
      );
    }
    seenKeys.add(key);
    idx += 1;

    if (rest.length > 0) {
      const parsedVal = parseStrictYamlFlowValue(rest, 0, depth + 1, ctx);
      if (skipStrictYamlSpaces(rest, parsedVal.pos) !== rest.length) {
        throw new ParityRefusalError(
          ctx.errorCode,
          `${ctx.filePath}: unexpected trailing tokens in ${ctx.label} value`,
        );
      }
      if (idx < lines.length && lines[idx].indent > baseIndent) {
        throw new ParityRefusalError(
          ctx.errorCode,
          `${ctx.filePath}: multiline plain scalar is not allowed in ${ctx.label}`,
        );
      }
      defineOwnField(obj, key, parsedVal.value);
    } else if (idx < lines.length && lines[idx].indent > baseIndent) {
      const childIndent = lines[idx].indent;
      const nested =
        lines[idx].text === "-" || lines[idx].text.startsWith("- ")
          ? parseStrictYamlBlockSequence(lines, idx, childIndent, depth + 1, ctx)
          : parseStrictYamlBlockMapping(lines, idx, childIndent, depth + 1, ctx);
      defineOwnField(obj, key, nested.value);
      idx = nested.nextIdx;
    } else if (
      idx < lines.length &&
      lines[idx].indent === baseIndent &&
      (lines[idx].text === "-" || lines[idx].text.startsWith("- "))
    ) {
      const nested = parseStrictYamlBlockSequence(lines, idx, baseIndent, depth + 1, ctx);
      defineOwnField(obj, key, nested.value);
      idx = nested.nextIdx;
    } else {
      defineOwnField(obj, key, null);
    }
  }
  if (seenKeys.size === 0) {
    throw new ParityRefusalError(
      ctx.errorCode,
      `${ctx.filePath}: expected block mapping in ${ctx.label}`,
    );
  }
  return { value: obj, nextIdx: idx };
}

function parseStrictYamlDocument(yamlText, { filePath, errorCode, mode }) {
  const label = mode === "frontmatter" ? "prompt frontmatter" : "project config YAML";
  const ctx = { filePath, errorCode, mode, label };
  if (typeof yamlText !== "string") {
    throw new ParityRefusalError(errorCode, `${filePath}: ${label} must be a string`);
  }
  for (let i = 0; i < yamlText.length; i += 1) {
    const code = yamlText.charCodeAt(i);
    if (code === 0x09) {
      throw new ParityRefusalError(
        errorCode,
        `${filePath}: tab characters are not allowed in ${label}`,
      );
    }
    if (code !== 0x0a && (code < 0x20 || code > 0x7e)) {
      throw new ParityRefusalError(
        errorCode,
        `${filePath}: ${label} contains disallowed character U+${code.toString(16).toUpperCase().padStart(4, "0")}`,
      );
    }
  }

  const lines = [];
  for (const rawLine of yamlText.split("\n")) {
    const stripped = stripStrictYamlLineComment(rawLine, ctx);
    const trimmedRight = stripped.replace(/ +$/g, "");
    if (trimmedRight.length === 0) continue;
    let indent = 0;
    while (indent < trimmedRight.length && trimmedRight[indent] === " ") {
      indent += 1;
    }
    const text = trimmedRight.slice(indent);
    if (
      text.startsWith("%") ||
      text === "---" ||
      text.startsWith("--- ") ||
      text === "..." ||
      text.startsWith("... ")
    ) {
      throw new ParityRefusalError(
        errorCode,
        `${filePath}: YAML directives and embedded document markers are not allowed in ${label}`,
      );
    }
    lines.push({ indent, text });
  }

  if (lines.length === 0) return {};
  if (lines[0].indent !== 0) {
    throw new ParityRefusalError(
      errorCode,
      `${filePath}: top-level ${label} must start at column 0`,
    );
  }
  if (lines[0].text.startsWith("{")) {
    const joined = lines.map((l) => l.text).join(" ");
    const parsed = parseStrictYamlFlowMapping(joined, 0, 0, ctx);
    if (skipStrictYamlSpaces(joined, parsed.pos) !== joined.length) {
      throw new ParityRefusalError(
        errorCode,
        `${filePath}: unexpected trailing tokens after ${label} flow mapping`,
      );
    }
    return parsed.value;
  }

  const parsed = parseStrictYamlBlockMapping(lines, 0, 0, 0, ctx);
  if (parsed.nextIdx !== lines.length) {
    throw new ParityRefusalError(
      errorCode,
      `${filePath}: unexpected trailing content in ${label}`,
    );
  }
  return parsed.value;
}

export function parsePromptFrontmatterStrict(yamlText, filePath = "<prompt-file>") {
  return parseStrictYamlDocument(yamlText, {
    filePath,
    errorCode: "invalid-prompt-frontmatter",
    mode: "frontmatter",
  });
}

function deepEqualYaml(a, b) {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqualYaml(a[i], b[i])) return false;
    }
    return true;
  }
  const protoA = Object.getPrototypeOf(a);
  const protoB = Object.getPrototypeOf(b);
  if (
    (protoA !== Object.prototype && protoA !== null) ||
    (protoB !== Object.prototype && protoB !== null)
  ) {
    return false;
  }
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const k of keysA) {
    if (!Object.hasOwn(b, k)) return false;
    if (!deepEqualYaml(a[k], b[k])) return false;
  }
  return true;
}

export function validatePromptFrontmatter(
  content,
  { allowedAgents = ALLOWED_STUB_AGENTS, filePath = "<prompt-file>" } = {},
) {
  assertSafePromptText(content, filePath);
  const { yamlText, body } = splitPromptFrontmatterAndBody(content, filePath);
  if (body.length > 0 && !isSafeFreeText(body, { allowNewline: true })) {
    throw new ParityRefusalError(
      "disallowed-character",
      `${filePath}: prompt body must use only Rule 4 free-text characters and must not start with "-"`,
    );
  }
  if (yamlText === null) return { foreachAgents: [] };

  const strictParsed = parsePromptFrontmatterStrict(yamlText, filePath);
  const rawBunParsed = parseYamlStrict(yamlText, filePath, "invalid-prompt-frontmatter");
  const bunParsed = rawBunParsed === null || rawBunParsed === undefined ? {} : rawBunParsed;
  if (!deepEqualYaml(strictParsed, bunParsed)) {
    throw new ParityRefusalError(
      "invalid-prompt-frontmatter",
      `${filePath}: frontmatter failed parser agreement check`,
    );
  }
  const parsed = strictParsed;
  if (!isPlainObject(parsed)) {
    throw new ParityRefusalError(
      "invalid-prompt-frontmatter",
      `${filePath}: prompt frontmatter must be a YAML mapping`,
    );
  }
  for (const k of Object.keys(parsed)) {
    if (hasEdgeSpace(k)) {
      throw new ParityRefusalError(
        "invalid-prompt-frontmatter",
        `${filePath}: padded frontmatter key "${k}" is not allowed`,
      );
    }
  }

  const foreachAgents = [];
  if (parsed.foreach !== undefined && parsed.foreach !== null) {
    if (!isPlainObject(parsed.foreach) || Object.keys(parsed.foreach).length === 0) {
      throw new ParityRefusalError(
        "invalid-prompt-frontmatter",
        `${filePath}: prompt frontmatter foreach must be a non-empty mapping`,
      );
    }
    const allowedSet = new Set(allowedAgents);
    for (const [rawKey, rawValues] of Object.entries(parsed.foreach)) {
      if (hasEdgeSpace(rawKey)) {
        throw new ParityRefusalError(
          "invalid-name",
          `${filePath}: prompt frontmatter foreach key "${rawKey}" must not have leading or trailing spaces`,
        );
      }
      if (!Array.isArray(rawValues) || rawValues.length === 0) {
        throw new ParityRefusalError(
          "invalid-prompt-frontmatter",
          `${filePath}: prompt frontmatter foreach.${rawKey} must be a non-empty list`,
        );
      }
      for (const rawVal of rawValues) {
        if (typeof rawVal !== "string" || rawVal.length === 0) {
          throw new ParityRefusalError(
            rawKey === "agent" ? "disallowed-agent" : "invalid-prompt-frontmatter",
            `${filePath}: prompt frontmatter foreach.${rawKey} values must be non-empty strings`,
          );
        }
        if (rawKey === "agent") {
          if (!allowedSet.has(rawVal)) {
            throw new ParityRefusalError(
              "disallowed-agent",
              `${filePath}: prompt frontmatter foreach.agent "${rawVal}" is not in allowed stub agents`,
            );
          }
          foreachAgents.push(rawVal);
        }
        if (!isSafeName(rawKey) || !isSafeName(rawVal)) {
          throw new ParityRefusalError(
            "invalid-name",
            `${filePath}: prompt frontmatter foreach "${rawKey}": "${rawVal}" must start with a letter or digit`,
          );
        }
      }
    }
  }

  return { foreachAgents };
}

export function isSafeName(value) {
  if (typeof value !== "string" || value.length === 0) return false;
  if (!SAFE_NAME_RE.test(value)) return false;
  if (value.includes("..") || value.includes("@{") || value.includes("//")) return false;
  if (value.endsWith(".") || value.endsWith("/") || value.endsWith(".lock")) return false;
  for (const segment of value.split("/")) {
    if (segment.length === 0 || segment.startsWith(".")) return false;
  }
  return true;
}

export function isSafeBranchTemplate(value) {
  if (typeof value !== "string" || value.length === 0) return false;
  if (!SAFE_BRANCH_TEMPLATE_RE.test(value)) return false;
  if (value.includes("..") || value.includes("//")) return false;
  if (value.endsWith(".") || value.endsWith("/") || value.endsWith(".lock")) return false;
  for (const segment of value.split("/")) {
    if (segment.length === 0 || segment.startsWith(".")) return false;
  }
  return true;
}

export function validateSafeName(value, label = "name") {
  if (!isSafeName(value)) {
    throw new ParityRefusalError(
      "invalid-name",
      `${label} "${value ?? ""}" must start with a letter or digit and contain only safe name characters`,
    );
  }
}

export function validateWrittenRelPath(relPath) {
  if (!isRelativeSafePath(relPath, { allowDotConfig: true })) {
    throw new ParityRefusalError(
      "disallowed-write-path",
      `write path "${relPath ?? ""}" must be a Rule 4/5 relative path inside the temp repository`,
    );
  }
}

function validateMarkerRelPath(relPath) {
  if (!isRelativeSafePath(relPath, { allowDotConfig: false })) {
    return `unsafe marker path "${relPath ?? ""}"`;
  }
  return null;
}

export function validateTestProgramArgs(
  args,
  {
    forShellString = false,
    agentModeOnly = false,
    allowNoDaemon = false,
    requireTrailingSeparator = false,
    requireEndingMode = false,
  } = {},
) {
  if (!Array.isArray(args) || !args.every((a) => typeof a === "string")) {
    return { ok: false, reason: "test program arguments must be strings" };
  }

  let optionArgs = args;
  if (requireTrailingSeparator) {
    if (args.length === 0 || args[args.length - 1] !== "--") {
      return {
        ok: false,
        reason: 'pane test program command must end with "--" end-of-options barrier',
      };
    }
    optionArgs = args.slice(0, -1);
  }

  const checkShellSafe = (tok) => {
    if (forShellString && (SHELL_METACHAR_RE.test(tok) || /\s/.test(tok))) {
      return `shell metacharacter or whitespace in test program argument "${tok}"`;
    }
    return null;
  };

  let explicitMode = null;
  let hasMarker = false;
  let hasPrint = false;
  let hasExit = false;

  for (let i = 0; i < optionArgs.length; i += 1) {
    const tok = optionArgs[i];
    if (tok === "--") {
      return { ok: false, reason: 'unexpected "--" in test program arguments' };
    }
    if (tok === "--no-daemon" && allowNoDaemon) {
      continue;
    }
    const shellErr = checkShellSafe(tok);
    if (shellErr) return { ok: false, reason: shellErr };

    let flag = tok;
    let val;
    const eqIdx = tok.indexOf("=");
    if (eqIdx !== -1 && tok.startsWith("--")) {
      flag = tok.slice(0, eqIdx);
      val = tok.slice(eqIdx + 1);
    } else if (tok.startsWith("--")) {
      val = optionArgs[i + 1];
      if (val === undefined) {
        return { ok: false, reason: `test program flag "${flag}" requires a value` };
      }
      i += 1;
    } else {
      return { ok: false, reason: `unexpected test program argument "${tok}"` };
    }

    const valShellErr = checkShellSafe(val);
    if (valShellErr) return { ok: false, reason: valShellErr };

    switch (flag) {
      case "--mode":
        if (agentModeOnly) {
          if (val !== "agent") {
            return {
              ok: false,
              reason: `pane test program mode "${val}" is refused (only hardened "agent" mode is allowed)`,
            };
          }
        } else if (!STUB_MODES.has(val)) {
          return { ok: false, reason: `unsupported test program mode "${val}"` };
        }
        explicitMode = val;
        break;
      case "--agent":
        if (!SAFE_AGENT_TOKEN_RE.test(val)) {
          return { ok: false, reason: `invalid test program --agent "${val}"` };
        }
        break;
      case "--print":
      case "--text":
        if (agentModeOnly) {
          return {
            ok: false,
            reason: `test program flag "${flag}" is refused in hardened agent pane mode`,
          };
        }
        if (val.length > FREE_TEXT_MAX_LENGTH) {
          return {
            ok: false,
            code: "text-too-long",
            reason: `test program flag "${flag}" exceeds max length (${val.length} > ${FREE_TEXT_MAX_LENGTH} bytes)`,
          };
        }
        if (!isSafeFreeText(val)) {
          return {
            ok: false,
            reason: `test program flag "${flag}" value "${val}" must use Rule 4 free-text characters and must not start with "-"`,
          };
        }
        if (flag === "--print") hasPrint = true;
        break;
      case "--exit":
        if (agentModeOnly) {
          return {
            ok: false,
            reason: 'test program flag "--exit" is refused in hardened agent pane mode',
          };
        }
        if (!/^\d+$/.test(val)) {
          return { ok: false, reason: `invalid non-negative integer for --exit: "${val}"` };
        }
        hasExit = true;
        break;
      case "--marker": {
        if (agentModeOnly) {
          return {
            ok: false,
            reason: 'test program flag "--marker" is refused in hardened agent pane mode',
          };
        }
        const markerErr = validateMarkerRelPath(val);
        if (markerErr) return { ok: false, reason: markerErr };
        hasMarker = true;
        break;
      }
      case "--name":
        if (agentModeOnly) {
          return {
            ok: false,
            reason: 'test program flag "--name" is refused in hardened agent pane mode',
          };
        }
        if (!isSafeName(val)) {
          return { ok: false, reason: `invalid --name "${val}"` };
        }
        break;
      default:
        return { ok: false, reason: `disallowed test program flag "${flag}"` };
    }
  }

  if (requireEndingMode) {
    const effectiveMode =
      explicitMode ?? (hasMarker ? "marker" : hasPrint ? "print" : hasExit ? "exit" : "agent");
    if (!ENDING_STUB_MODES.has(effectiveMode)) {
      return {
        ok: false,
        code: "disallowed-run-command",
        reason:
          "run test program requires an ending mode (--mode print|exit|marker|auto-name, or --print/--exit/--marker)",
      };
    }
  }

  return { ok: true };
}

function validateValueClass(valueClass, val, { flag, allowedSet }) {
  if (!Object.hasOwn(VALUE_CLASSES, valueClass)) {
    return {
      kind: "refuse",
      code: "undeclared-value-class",
      reason: `undeclared value class "${valueClass}" for "${flag}"`,
    };
  }
  switch (valueClass) {
    case "name":
      if (!isSafeName(val)) {
        return {
          kind: "refuse",
          code: "invalid-name",
          reason: `${flag} value "${val}" must start with a letter or digit`,
        };
      }
      return null;
    case "target":
      if (val.startsWith("block:")) {
        return {
          kind: "refuse",
          code: "disallowed-block-target",
          reason: `${flag} refuses raw block target "${val}"`,
        };
      }
      if (!isSafeName(val)) {
        return {
          kind: "refuse",
          code: "invalid-name",
          reason: `${flag} target "${val}" must start with a letter or digit`,
        };
      }
      return null;
    case "remote-name":
      if (val !== "{host}" && val !== "local" && !isSafeName(val)) {
        return {
          kind: "refuse",
          code: "invalid-name",
          reason: `${flag} remote "${val}" must be {host}, local, or a safe identifier`,
        };
      }
      return null;
    case "agent":
      if (!allowedSet.has(val)) {
        return {
          kind: "refuse",
          code: "disallowed-agent",
          reason: `agent "${val}" is not in allowed stub agents`,
        };
      }
      return null;
    case "foreach-matrix": {
      if (val.includes(";")) {
        return {
          kind: "refuse",
          code: "invalid-name",
          reason: `option "${flag}" must not contain ";"; pass repeated --foreach key:val1,val2 flags instead`,
        };
      }
      const colonIdx = val.indexOf(":");
      if (colonIdx <= 0) {
        return {
          kind: "refuse",
          code: "invalid-name",
          reason: `option "${flag}" entry "${val}" must have the form key:val1,val2`,
        };
      }
      const k = val.slice(0, colonIdx);
      const items = val.slice(colonIdx + 1).split(",");
      if (items.length === 0 || items.some((item) => item.length === 0)) {
        return {
          kind: "refuse",
          code: "invalid-name",
          reason: `option "${flag}" entry "${val}" must not contain empty values`,
        };
      }
      if (k === "agent") {
        for (const item of items) {
          if (!allowedSet.has(item)) {
            return {
              kind: "refuse",
              code: "disallowed-agent",
              reason: `foreach agent "${item}" is not in allowed stub agents`,
            };
          }
        }
      }
      if (!isSafeName(k) || !items.every((item) => isSafeName(item))) {
        return {
          kind: "refuse",
          code: "invalid-name",
          reason: `option "${flag}" names and values in "${val}" must start with a letter or digit`,
        };
      }
      return null;
    }
    case "branch-template":
      if (val.length > BRANCH_TEMPLATE_MAX_LENGTH) {
        return {
          kind: "refuse",
          code: "text-too-long",
          reason: `option "${flag}" exceeds max length (${BRANCH_TEMPLATE_MAX_LENGTH} bytes)`,
        };
      }
      if (!isSafeBranchTemplate(val)) {
        return {
          kind: "refuse",
          code: "invalid-name",
          reason: `option "${flag}" value "${val}" may contain only safe branch characters, {prefix}, and {{ <ident> }} placeholders`,
        };
      }
      return null;
    case "pr-ref": {
      const isNumericPr = /^\d+$/.test(val);
      const isGitHubPrUrl = GITHUB_PR_URL_RE.test(val);
      if (!isNumericPr && !isGitHubPrUrl) {
        return {
          kind: "refuse",
          code: "disallowed-program-option",
          reason: `add --pr "${val}" is refused (only numeric PR numbers or github.com PR URLs are allowed)`,
        };
      }
      return null;
    }
    case "forge":
      if (val !== "github") {
        return {
          kind: "refuse",
          code: "disallowed-program-option",
          reason: `add --forge "${val}" is refused (only "github" is allowed; other forges start external CLIs)`,
        };
      }
      return null;
    case "mux-mode":
      if (!MUX_MODES.has(val)) {
        return {
          kind: "refuse",
          code: "invalid-option-value",
          reason: `option "${flag}" value "${val}" must be "window" or "session"`,
        };
      }
      return null;
    case "wait-status":
      if (!WAIT_STATUSES.has(val)) {
        return {
          kind: "refuse",
          code: "invalid-option-value",
          reason: `option "${flag}" value "${val}" must be one of working, waiting, done`,
        };
      }
      return null;
    case "status-list": {
      const parts = val.split(",");
      if (parts.length === 0 || parts.some((p) => !WAIT_STATUSES.has(p))) {
        return {
          kind: "refuse",
          code: "invalid-option-value",
          reason: `option "${flag}" value "${val}" must be comma-separated members of working, waiting, done`,
        };
      }
      return null;
    }
    case "completion-shell":
      if (!COMPLETION_SHELLS.has(val)) {
        return {
          kind: "refuse",
          code: "disallowed-completions-shell",
          reason: `completions requires a shell from ${[...COMPLETION_SHELLS].join(", ")}`,
        };
      }
      return null;
    case "positive-int":
      if (!POSITIVE_INT_RE.test(val) || !Number.isSafeInteger(Number(val))) {
        return {
          kind: "refuse",
          code: "invalid-option-value",
          reason: `option "${flag}" value "${val}" must be a positive integer`,
        };
      }
      return null;
    case "repo-config-path":
      if (!isRelativeSafePath(val, { allowDotConfig: true })) {
        return {
          kind: "refuse",
          code: "unsafe-option-path",
          reason: `option "${flag}" path "${val}" must be a Rule 4/5 relative path inside the repository`,
        };
      }
      return null;
    case "prompt-file-path":
    case "send-file-path":
      if (!isRelativeSafePath(val, { allowDotConfig: false })) {
        return {
          kind: "refuse",
          code: "unsafe-option-path",
          reason: `option "${flag}" path "${val}" must be a Rule 4/5 relative path inside the repository`,
        };
      }
      return null;
    case "prompt-text":
      if (val.length > FREE_TEXT_MAX_LENGTH) {
        return {
          kind: "refuse",
          code: "text-too-long",
          reason: `option "${flag}" exceeds max length (${FREE_TEXT_MAX_LENGTH} bytes)`,
        };
      }
      if (!isSafeFreeText(val)) {
        return {
          kind: "refuse",
          code: "disallowed-character",
          reason: `option "${flag}" must use only Rule 4 free-text characters and must not start with "-"`,
        };
      }
      try {
        validatePromptFrontmatter(val, { allowedAgents: allowedSet, filePath: flag });
      } catch (err) {
        if (err instanceof ParityRefusalError) {
          return { kind: "refuse", code: err.code, reason: err.message };
        }
        throw err;
      }
      return null;
    case "send-text":
      if (val.length > FREE_TEXT_MAX_LENGTH) {
        return {
          kind: "refuse",
          code: "text-too-long",
          reason: `${flag} exceeds max length (${FREE_TEXT_MAX_LENGTH} bytes)`,
        };
      }
      if (!isSafeFreeText(val)) {
        return {
          kind: "refuse",
          code: "disallowed-character",
          reason: `${flag} must use only Rule 4 free-text characters and must not start with "-"`,
        };
      }
      return null;
    case "session-id":
      if (!isSafeName(val)) {
        return {
          kind: "refuse",
          code: "invalid-name",
          reason: `option "${flag}" value "${val}" must start with a letter or digit`,
        };
      }
      return null;
    default:
      return {
        kind: "refuse",
        code: "undeclared-value-class",
        reason: `unsupported value class "${valueClass}" for "${flag}"`,
      };
  }
}

function buildSchemaLookups(schema) {
  const longMap = new Map();
  const shortMap = new Map();
  const refusedLong = new Map();
  const refusedShort = new Map();
  for (const opt of schema.options) {
    longMap.set(opt.long, opt);
    if (opt.short) shortMap.set(opt.short, opt);
  }
  for (const opt of schema.refusedOptions) {
    refusedLong.set(opt.long, opt);
    if (opt.short) refusedShort.set(opt.short, opt);
  }
  return { longMap, shortMap, refusedLong, refusedShort };
}

function recordOptionSideEffects(opt, flag, val, out) {
  if (opt.valueClass === "repo-config-path") {
    out.configPaths.push(val);
    out.pathOptions.push({ flag, value: val, scope: "repo" });
  } else if (opt.valueClass === "prompt-file-path") {
    out.promptFiles.push(val);
    out.pathOptions.push({ flag, value: val, scope: "run", kind: "prompt-file" });
  } else if (opt.valueClass === "send-file-path") {
    out.sendFiles.push(val);
    out.pathOptions.push({ flag, value: val, scope: "run", kind: "send-file" });
  }
  if (opt.long === "--layout") {
    out.layoutNames.push(val);
  }
}

function parseCommandOptions(cmd, rest, schema, { allowedSet, programHooks = {} }) {
  const { longMap, shortMap, refusedLong, refusedShort } = buildSchemaLookups(schema);
  const positionals = [];
  const configPaths = [];
  const pathOptions = [];
  const promptFiles = [];
  const sendFiles = [];
  const layoutNames = [];
  const seenLong = new Set();
  const seenShort = new Set();
  const out = { configPaths, pathOptions, promptFiles, sendFiles, layoutNames };
  let sepIdx = -1;

  for (let i = 0; i < rest.length; i += 1) {
    const tok = rest[i];
    if (tok === "--") {
      sepIdx = i;
      break;
    }

    if (tok.startsWith("--")) {
      const eqIdx = tok.indexOf("=");
      const flag = eqIdx === -1 ? tok : tok.slice(0, eqIdx);
      const inlineVal = eqIdx === -1 ? null : tok.slice(eqIdx + 1);

      const refused = refusedLong.get(flag);
      if (refused) {
        return { kind: "refuse", code: refused.code, reason: refused.reason };
      }

      const opt = longMap.get(flag);
      if (!opt) {
        return {
          kind: "refuse",
          code: "disallowed-option",
          reason: `option "${flag}" is not on the allow-list for "${cmd}"`,
        };
      }

      if (opt.gate && programHooks[opt.gate] !== true) {
        return {
          kind: "refuse",
          code: opt.refusalCode ?? "program-option-refused",
          reason: opt.refusalReason ?? `option "${flag}" requires ${opt.gate} to point at the test program`,
        };
      }

      if (opt.arity === "bool") {
        if (inlineVal !== null) {
          return {
            kind: "refuse",
            code: "disallowed-option",
            reason: `boolean option "${flag}" does not accept a value`,
          };
        }
        seenLong.add(flag);
        continue;
      }

      if (opt.arity === "opt-equals") {
        if (inlineVal !== null) {
          if (inlineVal.length === 0) {
            return {
              kind: "refuse",
              code: "missing-option-value",
              reason: `option "${flag}=" requires a non-empty value`,
            };
          }
          const err = validateValueClass(opt.valueClass, inlineVal, { flag, allowedSet });
          if (err) return err;
          recordOptionSideEffects(opt, flag, inlineVal, out);
        }
        seenLong.add(flag);
        continue;
      }

      if (opt.arity === "opt-value") {
        let val = inlineVal;
        if (val !== null && val.length === 0) {
          return {
            kind: "refuse",
            code: "missing-option-value",
            reason: `option "${flag}=" requires a non-empty value`,
          };
        }
        if (val === null) {
          const next = rest[i + 1];
          if (next !== undefined && next !== "--" && !next.startsWith("-")) {
            val = next;
            i += 1;
          }
        }
        if (val !== null) {
          const err = validateValueClass(opt.valueClass, val, { flag, allowedSet });
          if (err) return err;
          recordOptionSideEffects(opt, flag, val, out);
        }
        seenLong.add(flag);
        continue;
      }

      if (opt.arity === "value") {
        let val = inlineVal;
        if (val === null) {
          val = rest[i + 1];
          if (val === undefined || val === "--") {
            return {
              kind: "refuse",
              code: "missing-option-value",
              reason: `option "${flag}" requires a value`,
            };
          }
          i += 1;
        }
        if (val.length === 0) {
          return {
            kind: "refuse",
            code: "missing-option-value",
            reason: `option "${flag}" requires a non-empty value`,
          };
        }
        const err = validateValueClass(opt.valueClass, val, { flag, allowedSet });
        if (err) return err;
        recordOptionSideEffects(opt, flag, val, out);
        seenLong.add(flag);
        continue;
      }

      return {
        kind: "refuse",
        code: "disallowed-option",
        reason: `option "${flag}" has unsupported arity "${opt.arity}"`,
      };
    }

    if (tok.startsWith("-") && tok.length >= 2) {
      for (let j = 1; j < tok.length; j += 1) {
        const ch = tok[j];
        const shortFlag = `-${ch}`;

        const refused = refusedShort.get(ch);
        if (refused) {
          return { kind: "refuse", code: refused.code, reason: refused.reason };
        }

        const opt = shortMap.get(ch);
        if (!opt) {
          return {
            kind: "refuse",
            code: "disallowed-option",
            reason: `option "${shortFlag}" is not on the allow-list for "${cmd}"`,
          };
        }

        if (opt.gate && programHooks[opt.gate] !== true) {
          return {
            kind: "refuse",
            code: opt.refusalCode ?? "program-option-refused",
            reason:
              opt.refusalReason ?? `option "${shortFlag}" requires ${opt.gate} to point at the test program`,
          };
        }

        if (opt.arity === "bool") {
          seenShort.add(ch);
          seenLong.add(opt.long);
          continue;
        }

        if (opt.arity === "value") {
          let val;
          if (j + 1 < tok.length) {
            const raw = tok.slice(j + 1);
            val = raw.startsWith("=") ? raw.slice(1) : raw;
          } else {
            val = rest[i + 1];
            if (val === undefined || val === "--") {
              return {
                kind: "refuse",
                code: "missing-option-value",
                reason: `option "${shortFlag}" requires a value`,
              };
            }
            i += 1;
          }
          if (!val) {
            return {
              kind: "refuse",
              code: "missing-option-value",
              reason: `option "${shortFlag}" requires a non-empty value`,
            };
          }
          const err = validateValueClass(opt.valueClass, val, { flag: shortFlag, allowedSet });
          if (err) return err;
          recordOptionSideEffects(opt, shortFlag, val, out);
          seenShort.add(ch);
          seenLong.add(opt.long);
          break;
        }

        return {
          kind: "refuse",
          code: "disallowed-option",
          reason: `option "${shortFlag}" has unsupported arity "${opt.arity}"`,
        };
      }
      continue;
    }

    positionals.push(tok);
  }

  return {
    kind: "ok",
    positionals,
    configPaths,
    pathOptions,
    promptFiles,
    sendFiles,
    layoutNames,
    seenLong,
    seenShort,
    sepIdx,
    afterSep: sepIdx === -1 ? [] : rest.slice(sepIdx + 1),
  };
}

function validatePositionals(cmd, positionals, schema, { allowedSet }) {
  const specs = schema.positionals ?? [];
  const lastSpec = specs.length > 0 ? specs[specs.length - 1] : null;
  const isVariadic = Boolean(lastSpec?.variadic);

  if (!isVariadic && positionals.length > specs.length) {
    return {
      kind: "refuse",
      code: "unexpected-positional",
      reason: `${cmd} accepts at most ${specs.length} positional argument(s), got ${positionals.length}`,
    };
  }

  for (let i = 0; i < specs.length; i += 1) {
    if (specs[i].required && positionals[i] === undefined) {
      return {
        kind: "refuse",
        code:
          specs[i].valueClass === "completion-shell"
            ? "disallowed-completions-shell"
            : "missing-positional",
        reason: `${cmd} requires positional argument <${specs[i].name}>`,
      };
    }
  }

  for (let i = 0; i < positionals.length; i += 1) {
    const posSpec = i < specs.length ? specs[i] : lastSpec;
    if (!posSpec) {
      return {
        kind: "refuse",
        code: "unexpected-positional",
        reason: `${cmd} has no declared class for positional argument ${i}`,
      };
    }
    const err = validateValueClass(posSpec.valueClass, positionals[i], {
      flag: `${cmd} <${posSpec.name}>`,
      allowedSet,
    });
    if (err) return err;
  }
  return null;
}

function validateRunCommandAfterSep(afterSep, { nodePath, stubPath } = {}) {
  if (!Array.isArray(afterSep) || afterSep.length === 0) {
    return {
      kind: "refuse",
      code: "disallowed-run-command",
      reason: "run requires -- followed by the parity test program ({stub})",
    };
  }

  let stubArgs = null;
  if (nodePath && stubPath) {
    if (afterSep[0] === nodePath && afterSep[1] === stubPath) {
      stubArgs = afterSep.slice(2);
    } else if (afterSep[0] === stubPath) {
      stubArgs = afterSep.slice(1);
    }
  } else if (afterSep[0] === "{stub}") {
    stubArgs = afterSep.slice(1);
  } else if (stubPath && afterSep[0] === stubPath) {
    stubArgs = afterSep.slice(1);
  }
  if (stubArgs === null) {
    return {
      kind: "refuse",
      code: "disallowed-run-command",
      reason: `run command after -- must invoke only the parity test program ({stub}), got "${afterSep[0]}"`,
    };
  }

  const argCheck = validateTestProgramArgs(stubArgs, {
    forShellString: true,
    requireEndingMode: true,
  });
  if (!argCheck.ok) {
    return {
      kind: "refuse",
      code: argCheck.code ?? "disallowed-run-command",
      reason: `run test program args refused: ${argCheck.reason}`,
    };
  }
  return null;
}

export function classifyInvocation(argv, opts = {}) {
  if (!Array.isArray(argv) || argv.length === 0 || !argv.every((a) => typeof a === "string")) {
    return { kind: "refuse", code: "invalid-argv", reason: "argv must be a non-empty string array" };
  }

  for (let i = 0; i < argv.length; i += 1) {
    try {
      assertPrintableAscii(argv[i], `argv[${i}]`, { allowNewline: false });
    } catch (err) {
      if (err instanceof ParityRefusalError) {
        return { kind: "refuse", code: err.code, reason: err.message };
      }
      throw err;
    }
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
  const programHooks = opts.programHooks ?? {};

  let schemaKey = cmd;
  let schemaRest = rest;

  if (cmd === "config") {
    const sub = rest[0];
    if (sub === "--help" || sub === "-h") {
      return {
        kind: "refuse",
        code: HELP_REFUSED.code,
        reason: HELP_REFUSED.reason,
      };
    }
    if (!sub || sub.startsWith("-")) {
      return {
        kind: "refuse",
        code: "disallowed-subcommand",
        reason: `config requires an allow-listed subcommand (path, reference), got "${sub ?? ""}"`,
      };
    }
    schemaKey = `config ${sub}`;
    schemaRest = rest.slice(1);
    if (!Object.hasOwn(COMMAND_SCHEMAS, schemaKey)) {
      return {
        kind: "refuse",
        code: "disallowed-subcommand",
        reason: `config subcommand "${sub}" is not on the allow-list`,
      };
    }
  } else if (cmd === "remote") {
    if (rest.length === 0) {
      schemaKey = "remote";
      schemaRest = [];
    } else if (rest[0].startsWith("-")) {
      schemaKey = "remote";
      schemaRest = rest;
    } else {
      const sub = rest[0];
      schemaKey = `remote ${sub}`;
      schemaRest = rest.slice(1);
      if (!Object.hasOwn(COMMAND_SCHEMAS, schemaKey)) {
        return {
          kind: "refuse",
          code: "disallowed-remote-subcommand",
          reason: `remote subcommand "remote ${sub}" is not on the allow-list`,
        };
      }
    }
  }

  const schema = COMMAND_SCHEMAS[schemaKey];
  if (!schema) {
    return {
      kind: "refuse",
      code: "non-carried-command",
      reason: `command "${schemaKey}" has no declared schema`,
    };
  }
  if (schema.gate && programHooks[schema.gate] !== true) {
    return {
      kind: "refuse",
      code: schema.refusalCode ?? "program-option-refused",
      reason: schema.refusalReason ?? `command "${schemaKey}" requires ${schema.gate}`,
    };
  }

  const parsed = parseCommandOptions(schemaKey, schemaRest, schema, { allowedSet, programHooks });
  if (parsed.kind === "refuse") return parsed;

  if (schemaKey === "add" && (parsed.seenLong.has("--auto-name") || parsed.seenShort.has("A"))) {
    const hasPromptInput =
      parsed.seenLong.has("--prompt") ||
      parsed.seenShort.has("p") ||
      parsed.seenLong.has("--prompt-file") ||
      parsed.seenShort.has("P");
    if (!hasPromptInput && programHooks.promptEditor !== true) {
      return {
        kind: "refuse",
        code: "program-option-refused",
        reason:
          "add --auto-name without --prompt or --prompt-file opens the prompt editor and requires promptEditor to point at the test program",
      };
    }
  }

  if (schema.afterSep) {
    const posErr = validatePositionals(schemaKey, parsed.positionals, schema, { allowedSet });
    if (posErr) return posErr;
    if (parsed.sepIdx === -1) {
      return {
        kind: "refuse",
        code: "disallowed-run-command",
        reason: "run requires -- followed by the parity test program ({stub})",
      };
    }
    const runRefusal = validateRunCommandAfterSep(parsed.afterSep, opts);
    if (runRefusal) return runRefusal;
  } else {
    const allPos = [...parsed.positionals, ...parsed.afterSep];
    const posErr = validatePositionals(schemaKey, allPos, schema, { allowedSet });
    if (posErr) return posErr;
  }

  if (schemaKey === "remote gc" && (parsed.seenLong.has("--force") || !parsed.seenLong.has("--dry-run"))) {
    return {
      kind: "lane-only",
      reason: "remote gc without --dry-run must never run through workrex",
      configPaths: [],
      pathOptions: [],
      promptFiles: [],
      sendFiles: [],
      layoutNames: [],
    };
  }

  if (schemaKey === "reap-agents" && (parsed.seenLong.has("--force") || parsed.seenShort.has("f"))) {
    return {
      kind: "lane-only",
      reason: "reap-agents --force must never run through workrex",
      configPaths: [],
      pathOptions: [],
      promptFiles: [],
      sendFiles: [],
      layoutNames: [],
    };
  }

  return {
    kind: "both",
    configPaths: parsed.configPaths,
    pathOptions: parsed.pathOptions,
    promptFiles: parsed.promptFiles,
    sendFiles: parsed.sendFiles,
    layoutNames: parsed.layoutNames,
  };
}

const STATIC_PLACEHOLDER_PREFIX = "lp-00000000";

function expandStaticPrefix(value, { nodePath = null, stubPath = null } = {}) {
  if (typeof value !== "string" || (nodePath && stubPath)) return value;
  return value.replaceAll("{prefix}", STATIC_PLACEHOLDER_PREFIX);
}

function validateWrittenProjectConfig(rawContent, filePath, opts = {}) {
  const expanded = expandStaticPrefix(rawContent, opts);
  const parsed = parseYamlStrict(expanded, filePath);
  return validateProjectConfigObject(parsed, {
    allowedAgents: opts.allowedAgents ?? ALLOWED_STUB_AGENTS,
    nodePath: opts.nodePath ?? null,
    stubPath: opts.stubPath ?? null,
    filePath,
  });
}

export function validateSetupStep(step, opts = {}) {
  if (!Array.isArray(step) || step.length === 0 || !step.every((s) => typeof s === "string")) {
    throw new ParityRefusalError(
      "invalid-setup-step",
      "each setup step must be a non-empty array of strings",
    );
  }

  for (let i = 0; i < step.length; i += 1) {
    const allowNl = step[0] === "write" && i === 2;
    assertPrintableAscii(step[i], `setup[${i}]`, { allowNewline: allowNl });
  }

  const kind = step[0];

  if (kind === "{tool}") {
    const toolArgv = step.slice(1);
    const endOfFlags = toolArgv.indexOf("--");
    const flagTokens = endOfFlags === -1 ? toolArgv : toolArgv.slice(0, endOfFlags);
    const hasHeadless = flagTokens.includes("--headless");
    const hasRemote = flagTokens.some((tok) => tok === "--remote" || tok.startsWith("--remote="));
    if (hasHeadless && hasRemote) {
      throw new ParityRefusalError(
        "invalid-setup-step",
        'refused setup tool invocation: "--headless" cannot be combined with "--remote" in setup (test the refusal in argv instead)',
      );
    }
    const classification = classifyInvocation(toolArgv, opts);
    if (classification.kind === "refuse") {
      throw new ParityRefusalError(
        classification.code,
        `refused setup tool invocation: ${classification.reason}`,
      );
    }
    return classification;
  }

  if (kind === "write") {
    if (step.length !== 3) {
      throw new ParityRefusalError(
        "invalid-setup-step",
        `write setup step must be ["write", relPath, content], got ${step.length} items`,
      );
    }
    validateWrittenRelPath(step[1]);
    const normPath = posix.normalize(step[1].replace(/\\/g, "/"));
    if (PROJECT_CONFIG_NAMES.has(posix.basename(normPath))) {
      validateWrittenProjectConfig(step[2], step[1], opts);
    }
    return { kind: "write" };
  }

  if (kind === "commit") {
    if (step.length !== 2 || step[1].length === 0 || /^ +$/.test(step[1])) {
      throw new ParityRefusalError(
        "invalid-setup-step",
        'commit setup step must be ["commit", nonEmptyMessage]',
      );
    }
    if (!isSafeFreeText(step[1])) {
      throw new ParityRefusalError(
        "disallowed-character",
        `commit message "${step[1]}" must use only Rule 4 free-text characters and must not start with "-"`,
      );
    }
    return { kind: "commit" };
  }

  if (kind === "branch") {
    if (step.length !== 2 && step.length !== 3) {
      throw new ParityRefusalError(
        "invalid-setup-step",
        'branch setup step must be ["branch", name] or ["branch", name, startPoint]',
      );
    }
    validateSafeName(step[1], "branch name");
    if (step.length === 3) {
      validateSafeName(step[2], "branch startPoint");
    }
    return { kind: "branch" };
  }

  if (kind === "checkout") {
    if (step.length !== 2) {
      throw new ParityRefusalError(
        "invalid-setup-step",
        'checkout setup step must be ["checkout", name]',
      );
    }
    validateSafeName(step[1], "checkout target");
    return { kind: "checkout" };
  }

  if (kind === "push") {
    for (let i = 1; i < step.length; i += 1) {
      if (step[i].startsWith("-") || step[i].startsWith("+")) {
        throw new ParityRefusalError(
          "disallowed-push-flag",
          `push setup step refuses flag or force-refspec token "${step[i]}"`,
        );
      }
    }
    if (step.length !== 3) {
      throw new ParityRefusalError(
        "invalid-setup-step",
        'push setup step must be ["push", "origin", branch]',
      );
    }
    if (step[1] !== "origin") {
      throw new ParityRefusalError(
        "disallowed-push-remote",
        `push setup step only allows remote "origin", got "${step[1]}"`,
      );
    }
    if (step[2].includes(":")) {
      throw new ParityRefusalError(
        "disallowed-push-refspec",
        `push setup step refuses refspec mapping "${step[2]}"`,
      );
    }
    validateSafeName(step[2], "push branch");
    const requiredPrefix =
      typeof opts.runPrefix === "string" && opts.runPrefix.length > 0
        ? opts.runPrefix
        : "{prefix}";
    if (!step[2].startsWith(requiredPrefix) || step[2].length <= requiredPrefix.length) {
      throw new ParityRefusalError(
        "disallowed-push-branch",
        `push branch "${step[2]}" must be prefixed with "${requiredPrefix}"`,
      );
    }
    return { kind: "push" };
  }

  throw new ParityRefusalError(
    "disallowed-setup-step",
    `setup step "${kind}" is not on the closed allow-list ({tool}, write, commit, branch, checkout, push)`,
  );
}

function assertCaseStringsPrintableAscii(parityCase) {
  const checkNested = (value, label) => {
    if (typeof value === "string") {
      assertPrintableAscii(value, label, { allowNewline: false });
      return;
    }
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) {
        checkNested(value[i], `${label}[${i}]`);
      }
      return;
    }
    if (isPlainObject(value)) {
      for (const [k, v] of Object.entries(value)) {
        assertPrintableAscii(k, `${label}.${k}`, { allowNewline: false });
        checkNested(v, `${label}.${k}`);
      }
    }
  };

  for (const key of Object.keys(parityCase)) {
    assertPrintableAscii(key, `case key "${key}"`, { allowNewline: false });
    const val = parityCase[key];
    if (key === "setup" && Array.isArray(val)) {
      for (let s = 0; s < val.length; s += 1) {
        const step = val[s];
        if (Array.isArray(step)) {
          for (let j = 0; j < step.length; j += 1) {
            if (typeof step[j] === "string") {
              const allowNl = step[0] === "write" && j === 2;
              assertPrintableAscii(step[j], `case setup[${s}][${j}]`, { allowNewline: allowNl });
            } else {
              checkNested(step[j], `case setup[${s}][${j}]`);
            }
          }
        } else {
          checkNested(step, `case setup[${s}]`);
        }
      }
      continue;
    }
    checkNested(val, `case.${key}`);
  }
}

export function validateCase(parityCase, opts = {}) {
  if (!parityCase || typeof parityCase !== "object" || Array.isArray(parityCase)) {
    throw new ParityRefusalError("invalid-case", "parity case must be an object");
  }
  assertCaseStringsPrintableAscii(parityCase);
  for (const key of Object.keys(parityCase)) {
    if (!CASE_ALLOWED_KEY_SET.has(key)) {
      throw new ParityRefusalError(
        "unknown-case-field",
        `parity case contains unknown field "${key}" (allowed: ${CASE_ALLOWED_KEYS.join(", ")})`,
      );
    }
  }
  if (typeof parityCase.name !== "string" || parityCase.name.length === 0 || /^ +$/.test(parityCase.name)) {
    throw new ParityRefusalError("invalid-case", "parity case must have a non-empty name");
  }
  if (hasEdgeSpace(parityCase.name)) {
    throw new ParityRefusalError("invalid-case", "parity case name must not have leading or trailing spaces");
  }
  if (typeof parityCase.command !== "string") {
    throw new ParityRefusalError("non-carried-command", "case command must be a string");
  }
  if (!CARRIED_COMMANDS.has(parityCase.command)) {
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
  if (parityCase.expectedDifference !== undefined) {
    const exp = parityCase.expectedDifference;
    const isNonEmptyText = (v) => typeof v === "string" && v.length > 0 && !/^\s+$/.test(v);
    if (typeof exp === "string") {
      if (!isNonEmptyText(exp)) {
        throw new ParityRefusalError(
          "invalid-case",
          `case "${parityCase.name}" expectedDifference must be a non-empty string when set`,
        );
      }
    } else if (exp && typeof exp === "object" && !Array.isArray(exp)) {
      const validOs = new Set(["win32", "linux", "darwin"]);
      const keys = Object.keys(exp);
      const unknownKeys = keys.filter((k) => k !== "os" && k !== "reason");
      if (unknownKeys.length > 0 || !validOs.has(exp.os) || !isNonEmptyText(exp.reason)) {
        throw new ParityRefusalError(
          "invalid-case",
          `case "${parityCase.name}" OS-scoped expectedDifference must be { os: "win32" | "linux" | "darwin", reason: "<non-empty string>" }`,
        );
      }
    } else {
      throw new ParityRefusalError(
        "invalid-case",
        `case "${parityCase.name}" expectedDifference must be a non-empty string or { os, reason } object when set`,
      );
    }
  }

  for (let i = 0; i < parityCase.argv.length; i += 1) {
    if (typeof parityCase.argv[i] !== "string") {
      throw new ParityRefusalError("invalid-argv", "argv must be a non-empty string array");
    }
  }

  for (let s = 0; s < parityCase.setup.length; s += 1) {
    const step = parityCase.setup[s];
    if (!Array.isArray(step) || step.length === 0 || !step.every((x) => typeof x === "string")) {
      throw new ParityRefusalError(
        "invalid-setup-step",
        "each setup step must be a non-empty array of strings",
      );
    }
  }

  let mode = "both";
  let laneOnlyReason = null;
  const writtenFiles = new Map();
  const repoRootLayoutsByFile = new Map();
  const allowedAgents = opts.allowedAgents ?? ALLOWED_STUB_AGENTS;
  const projectConfigOpts = {
    allowedAgents,
    nodePath: opts.nodePath ?? null,
    stubPath: opts.stubPath ?? null,
  };

  const checkWrittenProjectConfigsAndLayouts = (configPaths, layoutNames) => {
    const explicitLayouts = new Set();
    for (const cfgPath of configPaths ?? []) {
      if (typeof cfgPath !== "string" || cfgPath.length === 0) continue;
      const normCfg = posix.normalize(cfgPath.replace(/\\/g, "/"));
      if (writtenFiles.has(normCfg)) {
        const res = validateWrittenProjectConfig(
          writtenFiles.get(normCfg),
          cfgPath,
          projectConfigOpts,
        );
        for (const name of res.layouts) explicitLayouts.add(name);
      }
    }
    if ((layoutNames ?? []).length > 0) {
      const activeLayouts =
        (configPaths ?? []).length > 0
          ? explicitLayouts
          : new Set([...repoRootLayoutsByFile.values()].flatMap((s) => [...s]));
      for (const layoutName of layoutNames) {
        const resolvedLayoutName = expandStaticPrefix(layoutName, projectConfigOpts);
        if (!activeLayouts.has(resolvedLayoutName)) {
          throw new ParityRefusalError(
            "unknown-layout",
            `requested layout "${layoutName}" is not defined in a validated project config`,
          );
        }
      }
    }
  };

  const checkWrittenPromptFiles = (promptFiles) => {
    for (const pf of promptFiles ?? []) {
      if (typeof pf !== "string" || pf.length === 0) continue;
      const normPf = posix.normalize(pf.replace(/\\/g, "/"));
      if (writtenFiles.has(normPf)) {
        const rawContent = writtenFiles.get(normPf);
        const expandedContent =
          typeof rawContent === "string"
            ? rawContent.replaceAll("{prefix}", "lp-00000000")
            : rawContent;
        validatePromptFrontmatter(expandedContent, {
          allowedAgents,
          filePath: pf,
        });
      }
    }
  };

  const checkWrittenSendFiles = (sendFiles) => {
    for (const sf of sendFiles ?? []) {
      if (typeof sf !== "string" || sf.length === 0) continue;
      const normSf = posix.normalize(sf.replace(/\\/g, "/"));
      if (writtenFiles.has(normSf)) {
        const rawContent = writtenFiles.get(normSf);
        assertSafeSendContent(rawContent, sf, { allowNewline: true });
      }
    }
  };

  const checkStaticOptionPaths = (pathOptions) => {
    for (const opt of pathOptions ?? []) {
      const val = opt?.value;
      const allowDotConfig = opt?.scope === "repo";
      if (typeof val !== "string" || !isRelativeSafePath(val, { allowDotConfig })) {
        throw new ParityRefusalError(
          "unsafe-option-path",
          `option "${opt?.flag ?? "path"}" path "${val ?? ""}" must be a Rule 4/5 relative path inside the repository`,
        );
      }
    }
  };

  for (const step of parityCase.setup) {
    const stepClass = validateSetupStep(step, opts);
    if (stepClass.kind === "write") {
      const normPath = posix.normalize(step[1].replace(/\\/g, "/"));
      writtenFiles.set(normPath, step[2]);
      if (posix.dirname(normPath) === "." && PROJECT_CONFIG_NAMES.has(posix.basename(normPath))) {
        const res = validateWrittenProjectConfig(step[2], step[1], projectConfigOpts);
        repoRootLayoutsByFile.set(normPath, res.layouts);
      }
    } else if (step[0] === "{tool}") {
      checkStaticOptionPaths(stepClass.pathOptions);
      checkWrittenPromptFiles(stepClass.promptFiles);
      checkWrittenSendFiles(stepClass.sendFiles);
      checkWrittenProjectConfigsAndLayouts(stepClass.configPaths, stepClass.layoutNames);
    }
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
  checkStaticOptionPaths(argvClass.pathOptions);
  checkWrittenPromptFiles(argvClass.promptFiles);
  checkWrittenSendFiles(argvClass.sendFiles);
  checkWrittenProjectConfigsAndLayouts(argvClass.configPaths, argvClass.layoutNames);
  if (argvClass.kind === "lane-only") {
    mode = "lane-only";
    laneOnlyReason = laneOnlyReason ?? argvClass.reason;
  }

  const allTokens = [...parityCase.argv, ...parityCase.setup.flat()];
  const hasHost = allTokens.some((tok) => tok.includes("{host}"));

  return { mode, hasHost, reason: laneOnlyReason };
}

export function isRelativeSafePath(value, { allowDotConfig = false, allowDotPrefix = false } = {}) {
  if (typeof value !== "string" || value.length === 0 || hasEdgeSpace(value)) return false;
  if (value.includes("\0") || value.includes("\\")) return false;
  if (isAbsolute(value) || value.startsWith("/") || value.startsWith("~") || /^[A-Za-z]:/.test(value)) {
    return false;
  }
  const segments = value.split("/");
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    if (seg.length === 0 || seg === "." || seg === "..") return false;
    if (allowDotConfig && i === segments.length - 1 && PROJECT_CONFIG_NAMES.has(seg)) {
      continue;
    }
    if (allowDotPrefix && /^\.[A-Za-z0-9._-]+$/.test(seg) && !seg.includes("..")) {
      continue;
    }
    if (!SAFE_PATH_SEGMENT_RE.test(seg)) return false;
  }
  return true;
}

function isPlainObject(val) {
  return val !== null && typeof val === "object" && !Array.isArray(val);
}

function assertConfigStringsAscii(value, label) {
  if (typeof value === "string") {
    assertPrintableAscii(value, label, { allowNewline: false });
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      assertConfigStringsAscii(value[i], `${label}[${i}]`);
    }
    return;
  }
  if (isPlainObject(value)) {
    for (const [k, v] of Object.entries(value)) {
      assertPrintableAscii(k, `${label}.${k}`, { allowNewline: false });
      assertConfigStringsAscii(v, `${label}.${k}`);
    }
  }
}

function shellQuoteIfNeeded(value) {
  if (typeof value !== "string") return "";
  if (value.length === 0) return "''";
  if (/[\s"'\\$`!&|;()<>?*~#]/.test(value)) {
    return `'${value.replace(/'/g, "'\\''")}'`;
  }
  return value;
}

function validateStubCommandString(
  rawCmd,
  {
    nodePath,
    stubPath,
    filePath,
    label,
    requireExec = false,
    agentModeOnly = false,
    requireTrailingSeparator = false,
  },
) {
  if (typeof rawCmd !== "string" || rawCmd.length === 0 || hasEdgeSpace(rawCmd)) {
    throw new ParityRefusalError(
      "disallowed-project-command",
      `${filePath}: ${label} must be a non-empty command invoking the parity test program with no leading or trailing spaces`,
    );
  }
  assertPrintableAscii(rawCmd, `${filePath}: ${label}`, { allowNewline: false });
  const prefixes = [];
  if (requireExec) {
    if (nodePath && stubPath) {
      prefixes.push(`exec ${nodePath} ${stubPath}`);
      prefixes.push(`exec ${shellQuoteIfNeeded(nodePath)} ${shellQuoteIfNeeded(stubPath)}`);
    } else {
      prefixes.push("exec {stub}");
    }
  } else if (nodePath && stubPath) {
    prefixes.push(`${nodePath} ${stubPath}`);
    prefixes.push(`${shellQuoteIfNeeded(nodePath)} ${shellQuoteIfNeeded(stubPath)}`);
    prefixes.push(stubPath);
    prefixes.push(shellQuoteIfNeeded(stubPath));
  } else {
    prefixes.push("{stub}");
    if (stubPath) {
      prefixes.push(stubPath);
      prefixes.push(shellQuoteIfNeeded(stubPath));
    }
  }
  prefixes.sort((a, b) => b.length - a.length);

  let matchedRest = null;
  for (const pref of prefixes) {
    if (rawCmd === pref) {
      matchedRest = "";
      break;
    }
    if (rawCmd.startsWith(pref) && rawCmd[pref.length] === " ") {
      matchedRest = rawCmd.slice(pref.length + 1);
      break;
    }
  }

  if (matchedRest === null) {
    throw new ParityRefusalError(
      "disallowed-project-command",
      `${filePath}: ${label} command "${rawCmd}" must ${requireExec ? "exec " : ""}invoke only the parity test program`,
    );
  }

  if (matchedRest.length === 0) {
    if (requireTrailingSeparator) {
      throw new ParityRefusalError(
        "disallowed-project-command",
        `${filePath}: ${label} command must end with "--" end-of-options barrier`,
      );
    }
    return;
  }

  if (hasEdgeSpace(matchedRest) || SHELL_METACHAR_RE.test(matchedRest)) {
    throw new ParityRefusalError(
      "disallowed-project-command",
      `${filePath}: ${label} command contains disallowed spacing or shell metacharacters`,
    );
  }

  const args = matchedRest.split(" ");
  if (args.some((a) => a.length === 0)) {
    throw new ParityRefusalError(
      "disallowed-project-command",
      `${filePath}: ${label} command contains repeated spaces`,
    );
  }
  const check = validateTestProgramArgs(args, {
    forShellString: true,
    agentModeOnly,
    requireTrailingSeparator,
  });
  if (!check.ok) {
    throw new ParityRefusalError(
      check.code ?? "disallowed-project-command",
      `${filePath}: ${label} command refused: ${check.reason}`,
    );
  }
}

function validatePaneObject(pane, { allowedSet, nodePath, stubPath, filePath, label }) {
  if (!isPlainObject(pane)) {
    throw new ParityRefusalError(
      "invalid-project-config",
      `${filePath}: ${label} must be an object`,
    );
  }
  for (const key of Object.keys(pane)) {
    if (!PANE_ALLOWED_KEYS.has(key)) {
      throw new ParityRefusalError(
        "disallowed-project-config-key",
        `${filePath}: ${label} contains disallowed key "${key}"`,
      );
    }
  }
  if (pane.name !== undefined && pane.name !== null) {
    if (typeof pane.name !== "string" || !isSafeName(pane.name)) {
      throw new ParityRefusalError(
        "invalid-name",
        `${filePath}: ${label}.name "${pane.name ?? ""}" must start with a letter or digit`,
      );
    }
  }
  if (typeof pane.command !== "string" || pane.command.length === 0 || hasEdgeSpace(pane.command)) {
    throw new ParityRefusalError(
      "disallowed-project-command",
      `${filePath}: ${label} must specify a non-empty exact command (bare shell panes are refused)`,
    );
  }

  if (pane.command === "<agent>") return;

  const agentMatch = pane.command.match(/^<agent:([A-Za-z0-9._-]+)>$/);
  if (agentMatch) {
    if (!allowedSet.has(agentMatch[1])) {
      throw new ParityRefusalError(
        "disallowed-agent",
        `${filePath}: ${label} references disallowed agent "${agentMatch[1]}"`,
      );
    }
    return;
  }

  validateStubCommandString(pane.command, {
    nodePath,
    stubPath,
    filePath,
    label,
    requireExec: true,
    agentModeOnly: true,
    requireTrailingSeparator: true,
  });
}

function validatePanesArray(panes, ctx) {
  if (!Array.isArray(panes) || panes.length === 0) {
    throw new ParityRefusalError(
      "invalid-project-config",
      `${ctx.filePath}: ${ctx.label} must be a non-empty array of pane objects`,
    );
  }
  for (let i = 0; i < panes.length; i += 1) {
    validatePaneObject(panes[i], { ...ctx, label: `${ctx.label}[${i}]` });
  }
}

function validateFileListObject(val, filePath, keyName) {
  if (val === null || val === undefined) return;
  if (!isPlainObject(val)) {
    throw new ParityRefusalError(
      "invalid-project-config",
      `${filePath}: "${keyName}" must be an object`,
    );
  }
  for (const [subKey, list] of Object.entries(val)) {
    if (!FILES_ALLOWED_KEYS.has(subKey)) {
      throw new ParityRefusalError(
        "disallowed-project-config-key",
        `${filePath}: "${keyName}.${subKey}" is not allowed`,
      );
    }
    if (list === null || list === undefined) continue;
    if (!Array.isArray(list) || !list.every((item) => typeof item === "string")) {
      throw new ParityRefusalError(
        "invalid-project-config",
        `${filePath}: "${keyName}.${subKey}" must be an array of relative paths`,
      );
    }
    for (const item of list) {
      if (!isRelativeSafePath(item)) {
        throw new ParityRefusalError(
          "unsafe-project-path",
          `${filePath}: "${keyName}.${subKey}" contains path leaving the run directory: "${item}"`,
        );
      }
    }
  }
}

function validateHookList(val, { nodePath, stubPath, filePath, keyName }) {
  if (val === null || val === undefined) return;
  if (!Array.isArray(val)) {
    throw new ParityRefusalError(
      "invalid-project-config",
      `${filePath}: "${keyName}" must be an array of commands`,
    );
  }
  for (let i = 0; i < val.length; i += 1) {
    if (typeof val[i] !== "string") {
      throw new ParityRefusalError(
        "invalid-project-config",
        `${filePath}: "${keyName}[${i}]" must be a string`,
      );
    }
    if (val[i] === "<global>") continue;
    validateStubCommandString(val[i], {
      nodePath,
      stubPath,
      filePath,
      label: `${keyName}[${i}]`,
    });
  }
}

export function validateProjectConfigObject(
  parsed,
  {
    allowedAgents = ALLOWED_STUB_AGENTS,
    nodePath = null,
    stubPath = null,
    worktreeDir = null,
    filePath = "<project-config>",
  } = {},
) {
  const layouts = new Set();
  if (parsed === null || parsed === undefined) {
    return { layouts, worktreeDir: null };
  }
  if (!isPlainObject(parsed)) {
    throw new ParityRefusalError(
      "invalid-project-config",
      `${filePath}: project config must be a YAML mapping`,
    );
  }

  assertConfigStringsAscii(parsed, filePath);

  const allowedSet = new Set(allowedAgents);

  for (const key of Object.keys(parsed)) {
    if (!PROJECT_CONFIG_ALLOWED_KEYS.has(key)) {
      throw new ParityRefusalError(
        "disallowed-project-config-key",
        `${filePath}: key "${key}" is not on the project config allow-list`,
      );
    }
  }

  for (const nameKey of [
    "main_branch",
    "base_branch",
    "worktree_prefix",
    "window_prefix",
    "default_session",
  ]) {
    if (parsed[nameKey] !== undefined && parsed[nameKey] !== null) {
      if (typeof parsed[nameKey] !== "string" || !isSafeName(parsed[nameKey])) {
        throw new ParityRefusalError(
          "invalid-name",
          `${filePath}: ${nameKey} "${parsed[nameKey] ?? ""}" must start with a letter or digit`,
        );
      }
    }
  }

  if (parsed.worktree_dir !== undefined && parsed.worktree_dir !== null) {
    if (
      typeof parsed.worktree_dir !== "string" ||
      !isRelativeSafePath(parsed.worktree_dir, { allowDotConfig: false })
    ) {
      throw new ParityRefusalError(
        "unsafe-project-path",
        `${filePath}: worktree_dir "${parsed.worktree_dir ?? ""}" must be a Rule 4/5 relative path inside the repository`,
      );
    }
  }

  if (parsed.worktree_naming !== undefined && parsed.worktree_naming !== null) {
    if (parsed.worktree_naming !== "full" && parsed.worktree_naming !== "basename") {
      throw new ParityRefusalError(
        "invalid-project-config",
        `${filePath}: worktree_naming must be "full" or "basename"`,
      );
    }
  }

  if (parsed.merge_strategy !== undefined && parsed.merge_strategy !== null) {
    if (!["merge", "rebase", "squash"].includes(parsed.merge_strategy)) {
      throw new ParityRefusalError(
        "invalid-project-config",
        `${filePath}: invalid merge_strategy "${parsed.merge_strategy}"`,
      );
    }
  }

  if (parsed.mode !== undefined && parsed.mode !== null) {
    if (parsed.mode !== "window" && parsed.mode !== "session") {
      throw new ParityRefusalError(
        "invalid-project-config",
        `${filePath}: mode must be "window" or "session"`,
      );
    }
  }

  if (parsed.session_grouping !== undefined && parsed.session_grouping !== null) {
    if (parsed.session_grouping !== "none" && parsed.session_grouping !== "source_tab") {
      throw new ParityRefusalError(
        "invalid-project-config",
        `${filePath}: session_grouping must be "none" or "source_tab"`,
      );
    }
  }

  if (parsed.window_placement !== undefined && parsed.window_placement !== null) {
    if (parsed.window_placement !== "after_current" && parsed.window_placement !== "rightmost") {
      throw new ParityRefusalError(
        "invalid-project-config",
        `${filePath}: window_placement must be "after_current" or "rightmost"`,
      );
    }
  }

  if (parsed.placement !== undefined && parsed.placement !== null) {
    if (parsed.placement !== "local") {
      throw new ParityRefusalError(
        "disallowed-project-config-value",
        `${filePath}: placement "${parsed.placement}" is refused; only "local" is allowed`,
      );
    }
  }

  if (parsed.auto_update_check !== undefined && parsed.auto_update_check !== null) {
    if (parsed.auto_update_check !== false) {
      throw new ParityRefusalError(
        "disallowed-project-config-value",
        `${filePath}: auto_update_check must be false`,
      );
    }
  }

  for (const boolKey of [
    "merge_keep",
    "confirm_unmerged_removal",
    "status_format",
    "nerdfont",
    "prompt_file_only",
  ]) {
    if (parsed[boolKey] !== undefined && parsed[boolKey] !== null && typeof parsed[boolKey] !== "boolean") {
      throw new ParityRefusalError(
        "invalid-project-config",
        `${filePath}: "${boolKey}" must be a boolean`,
      );
    }
  }

  if (parsed.status_icons !== undefined && parsed.status_icons !== null) {
    if (!isPlainObject(parsed.status_icons)) {
      throw new ParityRefusalError("invalid-project-config", `${filePath}: status_icons must be an object`);
    }
    for (const [k, v] of Object.entries(parsed.status_icons)) {
      if (!STATUS_ICONS_ALLOWED_KEYS.has(k)) {
        throw new ParityRefusalError(
          "disallowed-project-config-key",
          `${filePath}: status_icons.${k} is not allowed`,
        );
      }
      if (v !== undefined && v !== null && typeof v !== "string") {
        throw new ParityRefusalError(
          "invalid-project-config",
          `${filePath}: status_icons.${k} must be a string`,
        );
      }
    }
  }

  for (const staleKey of ["stale_after", "stale_after_secs"]) {
    const val = parsed[staleKey];
    if (val !== undefined && val !== null) {
      const validNumber = typeof val === "number" && Number.isFinite(val) && val >= 0;
      const validDuration = typeof val === "string" && /^\d+[smhd]?$/.test(val);
      if (!validNumber && !validDuration) {
        throw new ParityRefusalError(
          "invalid-project-config",
          `${filePath}: ${staleKey} must be a non-negative number or duration`,
        );
      }
    }
  }

  validateFileListObject(parsed.files, filePath, "files");
  validateFileListObject(parsed.remote_files, filePath, "remote_files");

  if (parsed.agent !== undefined && parsed.agent !== null) {
    if (typeof parsed.agent !== "string" || !allowedSet.has(parsed.agent)) {
      throw new ParityRefusalError(
        "disallowed-agent",
        `${filePath}: agent "${parsed.agent}" is not in allowed stub agents`,
      );
    }
  }

  if (parsed.panes !== undefined && parsed.panes !== null) {
    validatePanesArray(parsed.panes, {
      allowedSet,
      nodePath,
      stubPath,
      filePath,
      label: "panes",
    });
  }

  if (parsed.windows !== undefined && parsed.windows !== null) {
    if (!Array.isArray(parsed.windows) || parsed.windows.length === 0) {
      throw new ParityRefusalError(
        "invalid-project-config",
        `${filePath}: windows must be a non-empty array`,
      );
    }
    for (let i = 0; i < parsed.windows.length; i += 1) {
      const win = parsed.windows[i];
      if (!isPlainObject(win)) {
        throw new ParityRefusalError(
          "invalid-project-config",
          `${filePath}: windows[${i}] must be an object`,
        );
      }
      for (const k of Object.keys(win)) {
        if (!WINDOW_ALLOWED_KEYS.has(k)) {
          throw new ParityRefusalError(
            "disallowed-project-config-key",
            `${filePath}: windows[${i}].${k} is not allowed`,
          );
        }
      }
      if (win.name !== undefined && win.name !== null) {
        if (typeof win.name !== "string" || !isSafeName(win.name)) {
          throw new ParityRefusalError(
            "invalid-name",
            `${filePath}: windows[${i}].name "${win.name ?? ""}" must start with a letter or digit`,
          );
        }
      }
      validatePanesArray(win.panes, {
        allowedSet,
        nodePath,
        stubPath,
        filePath,
        label: `windows[${i}].panes`,
      });
    }
  }

  if (parsed.layouts !== undefined && parsed.layouts !== null) {
    if (!isPlainObject(parsed.layouts)) {
      throw new ParityRefusalError("invalid-project-config", `${filePath}: layouts must be an object`);
    }
    for (const [layoutName, layoutVal] of Object.entries(parsed.layouts)) {
      if (!isSafeName(layoutName)) {
        throw new ParityRefusalError(
          "invalid-name",
          `${filePath}: layouts key "${layoutName}" must start with a letter or digit`,
        );
      }
      if (!isPlainObject(layoutVal)) {
        throw new ParityRefusalError(
          "invalid-project-config",
          `${filePath}: layouts.${layoutName} must be an object`,
        );
      }
      for (const k of Object.keys(layoutVal)) {
        if (!LAYOUT_ALLOWED_KEYS.has(k)) {
          throw new ParityRefusalError(
            "disallowed-project-config-key",
            `${filePath}: layouts.${layoutName}.${k} is not allowed`,
          );
        }
      }
      validatePanesArray(layoutVal.panes, {
        allowedSet,
        nodePath,
        stubPath,
        filePath,
        label: `layouts.${layoutName}.panes`,
      });
      layouts.add(layoutName);
    }
  }

  validateHookList(parsed.post_create, { nodePath, stubPath, filePath, keyName: "post_create" });
  validateHookList(parsed.pre_merge, { nodePath, stubPath, filePath, keyName: "pre_merge" });
  validateHookList(parsed.pre_remove, { nodePath, stubPath, filePath, keyName: "pre_remove" });

  return { layouts, worktreeDir: parsed.worktree_dir ?? null };
}

const VALID_AGENT_CONFIG_TARGETS = new Set(["posix", "windows"]);
const AGENT_DIR_PREFIX = ".lane-parity-agent/";
const WINDOWS_COMMAND_QUOTE_RE = /[\s\\'"]/;
const ALLOWED_WINDOWS_AGENT_ENTRY_KEYS = new Set(["type", "command", "args", "env"]);

export function formatWindowsDirectCommand(nodePath) {
  if (typeof nodePath !== "string" || nodePath.length === 0) return nodePath;
  if (!WINDOWS_COMMAND_QUOTE_RE.test(nodePath)) return nodePath;
  return `'${nodePath.replace(/'/g, "'\\''")}'`;
}

function isAbsolutePosixOrWindows(p) {
  return typeof p === "string" && (isAbsolute(p) || /^[A-Za-z]:[\\/]/.test(p));
}

function validateWindowsAgentEntry(name, entry, dirEnvKey, { stubPath, nodePath }) {
  for (const key of Object.keys(entry)) {
    if (!ALLOWED_WINDOWS_AGENT_ENTRY_KEYS.has(key)) {
      throw new ParityRefusalError(
        "invalid-agent-configs",
        `agent "${name}" has unexpected key "${key}"`,
      );
    }
  }
  const expectedCommand = formatWindowsDirectCommand(nodePath);
  if (entry.command !== expectedCommand || !Array.isArray(entry.args) || entry.args[0] !== stubPath) {
    throw new ParityRefusalError(
      "non-stub-agent",
      `agent "${name}" must invoke the parity stub directly via ${expectedCommand} ${stubPath} ... --`,
    );
  }
  if (entry.args.length < 2 || entry.args[entry.args.length - 1] !== "--") {
    throw new ParityRefusalError(
      "non-stub-agent",
      `agent "${name}" args must end with "--" end-of-options barrier`,
    );
  }
  if (!isPlainObject(entry.env)) {
    throw new ParityRefusalError(
      "unsafe-agent-dir",
      `agent "${name}" must set ${dirEnvKey} in entry.env`,
    );
  }
  const envKeys = Object.keys(entry.env);
  if (envKeys.length !== 1 || envKeys[0] !== dirEnvKey) {
    throw new ParityRefusalError(
      "unsafe-agent-dir",
      `agent "${name}" entry.env must contain only ${dirEnvKey}`,
    );
  }
  const dirVal = entry.env[dirEnvKey];
  if (
    typeof dirVal !== "string" ||
    !isRelativeSafePath(dirVal, { allowDotPrefix: true }) ||
    !dirVal.startsWith(AGENT_DIR_PREFIX)
  ) {
    throw new ParityRefusalError(
      "unsafe-agent-dir",
      `agent "${name}" must set ${dirEnvKey} to a relative path under ${AGENT_DIR_PREFIX}`,
    );
  }
  const stubArgs = entry.args.slice(1, -1);
  if (entry.type === "codex" && !stubArgs.includes("--no-daemon")) {
    throw new ParityRefusalError(
      "non-stub-agent",
      `agent "${name}" of type "codex" must include "--no-daemon" in stub args`,
    );
  }
  const argCheck = validateTestProgramArgs(stubArgs, {
    forShellString: true,
    agentModeOnly: true,
    allowNoDaemon: true,
  });
  if (!argCheck.ok) {
    throw new ParityRefusalError(
      "non-stub-agent",
      `agent "${name}" has disallowed stub args: ${argCheck.reason}`,
    );
  }
}

export function validateAgentConfigs(agents, { stubPath, nodePath, target = "posix" } = {}) {
  if (!VALID_AGENT_CONFIG_TARGETS.has(target)) {
    throw new ParityRefusalError(
      "invalid-agent-configs",
      `unsupported agent config target "${target ?? ""}"`,
    );
  }
  if (!agents || typeof agents !== "object" || Array.isArray(agents) || Object.keys(agents).length === 0) {
    throw new ParityRefusalError("invalid-agent-configs", "agents config must be a non-empty object");
  }
  if (!isAbsolutePosixOrWindows(stubPath)) {
    throw new ParityRefusalError("invalid-stub-path", "stubPath must be an absolute path");
  }
  if (!isAbsolutePosixOrWindows(nodePath)) {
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
    const dirEnvKey = AGENT_DIR_ENV[entry.type];
    if (target === "windows") {
      validateWindowsAgentEntry(name, entry, dirEnvKey, { stubPath, nodePath });
      continue;
    }
    const hasEntryEnv = entry.env && Object.keys(entry.env).length > 0;
    if (hasEntryEnv) {
      throw new ParityRefusalError(
        "non-stub-agent",
        `agent "${name}" must pass ${dirEnvKey} via "exec env ..." args (non-empty entry.env causes Workrex to emit "env ... exec")`,
      );
    }
    if (
      entry.command !== "exec" ||
      !Array.isArray(entry.args) ||
      entry.args[0] !== "env" ||
      typeof entry.args[1] !== "string" ||
      entry.args[2] !== nodePath ||
      entry.args[3] !== stubPath
    ) {
      throw new ParityRefusalError(
        "non-stub-agent",
        `agent "${name}" must exec the parity stub via exec env ${dirEnvKey}=<relDir> ${nodePath} ${stubPath} ... --`,
      );
    }
    const prefix = `${dirEnvKey}=`;
    if (!entry.args[1].startsWith(prefix)) {
      throw new ParityRefusalError(
        "unsafe-agent-dir",
        `agent "${name}" must set ${dirEnvKey} in exec env args`,
      );
    }
    const dirVal = entry.args[1].slice(prefix.length);
    if (!isRelativeSafePath(dirVal, { allowDotPrefix: true })) {
      throw new ParityRefusalError(
        "unsafe-agent-dir",
        `agent "${name}" must set ${dirEnvKey} to a relative path inside the worktree`,
      );
    }
    if (entry.args.length < 5 || entry.args[entry.args.length - 1] !== "--") {
      throw new ParityRefusalError(
        "non-stub-agent",
        `agent "${name}" args must end with "--" end-of-options barrier`,
      );
    }
    const stubArgs = entry.args.slice(4, -1);
    const argCheck = validateTestProgramArgs(stubArgs, {
      forShellString: true,
      agentModeOnly: true,
      allowNoDaemon: true,
    });
    if (!argCheck.ok) {
      throw new ParityRefusalError(
        "non-stub-agent",
        `agent "${name}" has disallowed stub args: ${argCheck.reason}`,
      );
    }
  }
}
