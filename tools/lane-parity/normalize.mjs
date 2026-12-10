import { existsSync, realpathSync } from "node:fs";

export const WORKREX_NODE_SESSION_TOKEN = "<WORKREX_NODE_SESSION>";
const WORKREX_NODE_SESSION_RE = /\bwr[0-9a-f]{8}\.x[0-9a-f]+-\d+\b/gi;
const UUID_PATTERN = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
const REX_ID_RE = new RegExp(`\\b(session|window|block|layer|client):${UUID_PATTERN}\\b`, "g");
const BARE_UUID_RE = new RegExp(`\\b${UUID_PATTERN}\\b`, "g");
const TIMESTAMP_RE =
  /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g;
const JSON_EPOCH_FIELD_RE =
  /("(?:created_at|createdAt|updated_at|updatedAt|updated_ts|started_at|startedAt|last_active_at|timestamp)"\s*:\s*)\d{10,13}\b/g;
const EPOCH_FIELD_KEYS = new Set([
  "created_at",
  "createdAt",
  "updated_at",
  "updatedAt",
  "updated_ts",
  "started_at",
  "startedAt",
  "last_active_at",
  "timestamp",
]);

const REX_TOKEN_MAP = {
  session: "<SESSION_ID>",
  window: "<WINDOW_ID>",
  block: "<BLOCK_ID>",
  layer: "<LAYER_ID>",
  client: "<CLIENT_ID>",
};

function pathVariants(rawPath) {
  if (typeof rawPath !== "string" || rawPath.length === 0) return [];
  const raw = rawPath.replace(/[\\/]+$/, "");
  const out = new Set([raw, raw.replace(/\\/g, "/"), raw.replace(/\//g, "\\")]);
  if (existsSync(raw)) {
    try {
      const real = realpathSync(raw).replace(/[\\/]+$/, "");
      out.add(real);
      out.add(real.replace(/\\/g, "/"));
      out.add(real.replace(/\//g, "\\"));
    } catch {
      return [...out].filter(Boolean);
    }
  }
  return [...out].filter(Boolean);
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildPathReplacements(ctx) {
  const specs = [
    [ctx.worktreeDir, "<WORKTREES>"],
    [ctx.repoDir, "<REPO>"],
    [ctx.slotRoot, "<SLOT>"],
    [ctx.runRoot, "<RUN_DIR>"],
    [ctx.hostProjectsDir, "<HOST_WORKTREES>"],
    [ctx.hostWorkrexNodeRoot, "<HOST_NODE_ROOT>"],
    [ctx.hostHome, "<HOST_HOME>"],
    [ctx.home, "<HOME>"],
  ];
  const pairs = [];
  for (const [value, token] of specs) {
    for (const variant of pathVariants(value)) {
      pairs.push([variant, token]);
    }
  }
  pairs.sort((a, b) => b[0].length - a[0].length);
  return pairs;
}

export function normalizeString(text, ctx = {}) {
  if (typeof text !== "string") return text;

  let out = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");

  for (const [needle, token] of buildPathReplacements(ctx)) {
    if (out.includes(needle)) {
      out = out.split(needle).join(token);
    }
  }

  out = out.replace(
    /<(WORKTREES|REPO|SLOT|RUN_DIR|HOME|HOST_WORKTREES|HOST_NODE_ROOT|HOST_HOME)>((?:\\[^\s"'`<>|]+)+)/g,
    (_, root, rest) => {
      return `<${root}>${rest.replace(/\\/g, "/")}`;
    },
  );
  out = out.replace(/<HOST_NODE_ROOT>\/projects\/r-[0-9a-f]+\/worktrees\//g, "<HOST_WORKTREES>/");
  out = out.replace(/<HOST_WORKTREES>\/[^/\s"'`<>|]+__worktrees\//g, "<HOST_WORKTREES>/");

  if (typeof ctx.prefix === "string" && ctx.prefix.length > 0) {
    out = out.split(ctx.prefix).join("<PREFIX>");
  }

  if (typeof ctx.hostName === "string" && ctx.hostName.length > 0) {
    const hostRe = new RegExp(
      `(?<![A-Za-z0-9._-])${escapeRegex(ctx.hostName)}(?![A-Za-z0-9._-])`,
      "g",
    );
    out = out.replace(hostRe, "<HOST>");
  }

  out = out.replace(REX_ID_RE, (_, kind) => REX_TOKEN_MAP[kind]);
  out = out.replace(WORKREX_NODE_SESSION_RE, WORKREX_NODE_SESSION_TOKEN);
  if (ctx.normalizeBareUuids !== false) {
    out = out.replace(BARE_UUID_RE, "<UUID>");
  }
  out = out.replace(TIMESTAMP_RE, "<TIMESTAMP>");
  out = out.replace(JSON_EPOCH_FIELD_RE, '$1"<TIMESTAMP>"');

  return out;
}

export function normalizeSymlinkTarget(target, ctx = {}) {
  if (typeof target !== "string") return target;
  const stripped = /^\\\\\?\\[A-Za-z]:\\/.test(target) ? target.slice(4) : target;
  return normalizeString(stripped, ctx).replace(/\\/g, "/");
}

export function normalizeValue(val, ctx = {}, parentKey = null) {
  if (
    typeof val === "number" &&
    Number.isInteger(val) &&
    parentKey !== null &&
    EPOCH_FIELD_KEYS.has(parentKey) &&
    val >= 1_000_000_000
  ) {
    return "<TIMESTAMP>";
  }
  if (typeof val === "string") {
    if (parentKey === "symlink" && ctx.normalizeSymlinkTargets !== false) {
      return normalizeSymlinkTarget(val, ctx);
    }
    return normalizeString(val, ctx);
  }
  if (Array.isArray(val)) return val.map((item) => normalizeValue(item, ctx));
  if (val && typeof val === "object") {
    const out = {};
    for (const key of Object.keys(val)) {
      const normalizedKey = normalizeString(key, ctx);
      out[normalizedKey] = normalizeValue(val[key], ctx, key);
    }
    return out;
  }
  return val;
}
