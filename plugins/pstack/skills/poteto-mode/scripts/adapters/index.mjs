import {
  closeSync,
  fstatSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
} from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import * as zlib from "node:zlib";
import { scrubText } from "../ledger-redact.mjs";
import * as claude from "./claude.mjs";
import * as codex from "./codex.mjs";
import * as agy from "./agy.mjs";
import * as pi from "./pi.mjs";
import * as opencode from "./opencode.mjs";
import * as omp from "./omp.mjs";
import * as muse from "./muse.mjs";
import * as grok from "./grok.mjs";

/**
 * A HarnessAdapter locates one root transcript and its native children.
 * parseIncremental(path, cursor, ctx) emits changed cumulative hour buckets,
 * tool and error upserts, child launches, observations and the next cursor.
 * Only the cursor's extra object survives the next poll alongside the byte
 * offset and last message ID. Keep transcript content out of that state.
 */
export const ADAPTERS = Object.freeze({
  claude,
  codex,
  agy,
  pi,
  opencode,
  omp,
  muse,
  grok,
});

const counts = ["input", "output", "cacheRead", "cacheWrite"];
const flags = [...counts, "effort", "toolCalls", "subagents", "incremental"];

export function validateAdapter(adapter) {
  if (
    !adapter?.id ||
    typeof adapter.id !== "string" ||
    flags.some((k) => typeof adapter.capabilities?.[k] !== "boolean") ||
    typeof adapter.locateSessions !== "function" ||
    typeof adapter.parseIncremental !== "function"
  )
    throw new TypeError("Invalid HarnessAdapter");
  return true;
}

export function getAdapter(harnessId) {
  if (!Object.hasOwn(ADAPTERS, harnessId)) return undefined;
  const adapter = ADAPTERS[harnessId];
  validateAdapter(adapter);
  if (adapter.id !== harnessId) throw new Error("HarnessAdapter ID mismatch");
  return adapter;
}

export function listAdapters() {
  return Object.keys(ADAPTERS).map(getAdapter);
}

export function files(dir, depth = 0) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .flatMap((entry) => {
      const path = join(dir, entry.name);
      if (entry.isFile()) return [path];
      return depth > 0 && entry.isDirectory() ? files(path, depth - 1) : [];
    })
    .sort();
}

export function json(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function readJson(path) {
  try {
    return json(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

export function query(path, sql, ...args) {
  let db;
  try {
    const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
    db = new DatabaseSync(path, { readOnly: true });
    return db.prepare(sql).all(...args);
  } catch {
    return [];
  } finally {
    db?.close();
  }
}

export function roleTag(description) {
  return typeof description === "string"
    ? (description.match(/^\[([^\]]+)\]/)?.[1].trim() ?? null)
    : null;
}

// The issue an agent was launched for, as in "[bug-fix] Own #12 slow axis".
export function issueTag(description) {
  const issue = /(?<!\bPR )#(\d+)\b/i.exec(description ?? "");
  return issue ? Number(issue[1]) : undefined;
}

export function timestamp(value, fallback) {
  if (value == null) return fallback;
  if (typeof value === "number") {
    if (value > 1e14) value /= 1000;
    else if (value < 1e11) value *= 1000;
  }
  const date = new Date(value);
  return isNaN(date) ? fallback : date.toISOString();
}

function tail(path, offset) {
  if (path.endsWith(".zst")) {
    const data = zlib.zstdDecompressSync(readFileSync(path));
    if (offset > data.length) offset = 0;
    return { data: data.subarray(offset), offset };
  }
  const fd = openSync(path, "r");
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return;
    if (offset > stat.size) offset = 0;
    const data = Buffer.alloc(stat.size - offset);
    let read = 0;
    while (read < data.length) {
      const n = readSync(fd, data, read, data.length - read, offset + read);
      if (!n) break;
      read += n;
    }
    return { data: data.subarray(0, read), offset };
  } finally {
    closeSync(fd);
  }
}

function targetOf(input) {
  const args = typeof input === "string" ? json(input) : input;
  const target =
    args?.file_path ??
    args?.filePath ??
    args?.path ??
    args?.Path ??
    args?.target_file ??
    args?.command ??
    args?.CommandLine ??
    args?.cmd ??
    args?.pattern;
  return typeof target === "string"
    ? scrubText(target.split("\n", 1)[0], { maxBytes: 256 })
    : null;
}

export function preview(value) {
  if (Array.isArray(value)) value = value.find((item) => item?.text)?.text;
  if (typeof value === "object") value = value?.message ?? value?.text;
  if (typeof value === "string") return scrubText(value, { maxBytes: 1024 });
  return null;
}

const count = (n) => (Number.isSafeInteger(n) && n >= 0 ? n : null);

function events(path, ctx, state, until) {
  const buckets = new Map(state.buckets);
  const pending = new Map(state.pending);
  const calls = new Map(),
    errors = new Map(),
    dirty = new Set();
  const launches = new Map(state.launches);
  // A session can predate the run it leads. Earlier records still advance the
  // parser's running totals, but they are not the run's work.
  const outside = (ts) =>
    Date.parse(ts) < Date.parse(ctx.since) ||
    Date.parse(ts) > Date.parse(until);
  return {
    state,
    observe(model, effort) {
      if (typeof model === "string" && model) state.model = model;
      if (typeof effort === "string" && effort) state.effort = effort;
    },
    usage(u, previous) {
      const model = u.model ?? state.model ?? ctx.model ?? "";
      const effort = u.effort ?? state.effort ?? ctx.effort ?? "";
      const ts = timestamp(u.ts, this.ts);
      if (outside(ts)) return;
      const hour = ts.slice(0, 13) + ":00:00.000Z";
      const key = JSON.stringify([model, effort, hour]);
      const b = buckets.get(key) ?? {
        model,
        effort,
        hour,
        calls: 0,
        reported: {},
      };
      b.calls +=
        (count(u.calls) ?? 1) - (previous ? (count(previous.calls) ?? 1) : 0);
      for (const field of counts) {
        const n = count(u[field]),
          old = count(previous?.[field]);
        b.reported[field] =
          (b.reported[field] ?? 0) + Number(n != null) - Number(old != null);
        b[field] = b.reported[field]
          ? (b[field] ?? 0) + (n ?? 0) - (old ?? 0)
          : null;
      }
      buckets.set(key, b);
      dirty.add(key);
    },
    start(id, name, input) {
      const callId = String(id ?? this.ref);
      if (pending.has(callId)) return;
      const call = {
        callId,
        toolName: name ?? "unknown",
        ts: this.ts,
        targetSummary: targetOf(input),
        status: "pending",
        transcriptRef: this.ref,
      };
      pending.set(callId, call);
      if (!outside(call.ts)) calls.set(callId, call);
    },
    hasPending(id) {
      return pending.has(String(id));
    },
    finish(id, { name, failed, message, exitCode, durationMs } = {}) {
      const callId = String(id ?? this.ref);
      const call = pending.get(callId) ??
        calls.get(callId) ?? {
          callId,
          toolName: name ?? "unknown",
          ts: this.ts,
          transcriptRef: this.ref,
        };
      pending.delete(callId);
      if (outside(call.ts)) return;
      const bad = failed || (Number.isInteger(exitCode) && exitCode !== 0);
      const errorPreview = bad ? preview(message) || "Tool failed" : null;
      const elapsed = Date.parse(this.ts) - Date.parse(call.ts);
      calls.set(callId, {
        ...call,
        status: bad ? "fail" : "pass",
        exitCode: Number.isInteger(exitCode) ? exitCode : null,
        durationMs: count(durationMs) ?? (elapsed > 0 ? elapsed : null),
        errorPreview,
      });
      if (bad) this.error(errorPreview, "tool", callId);
    },
    error(message, category = "harness", toolCallId) {
      if (outside(this.ts)) return;
      const errorId = toolCallId
        ? "tool:" + toolCallId
        : category + ":" + this.ref;
      errors.set(errorId, {
        errorId,
        ts: this.ts,
        category,
        toolCallId,
        messagePreview: preview(message) || "Error",
        transcriptRef: this.ref,
      });
    },
    spawn(child) {
      const key = child.agentId ?? child.toolUseId;
      if (key && !outside(this.ts))
        launches.set(key, { startedAt: this.ts, ...child });
    },
    result(byteOffset) {
      state.buckets = [...buckets];
      state.pending = [...pending];
      state.launches = [...launches];
      const pointer = (row) => ({ ...row, transcriptPath: path });
      return {
        nextCursor: {
          byteOffset,
          lastMessageId: this.messageId ?? null,
          extra: state,
        },
        usageBuckets: [...dirty].map((key) => {
          const { reported, ...bucket } = buckets.get(key);
          return bucket;
        }),
        toolCalls: [...calls.values()].map(pointer),
        errors: [...errors.values()].map(pointer),
        subagents: [...launches.values()],
        observedModel: state.model ?? null,
        observedEffort: state.effort ?? null,
        source: "transcript",
      };
    },
  };
}

export function unavailable() {
  return {
    nextCursor: null,
    usageBuckets: [],
    toolCalls: [],
    errors: [],
    subagents: [],
    observedModel: null,
    observedEffort: null,
    source: "unavailable",
  };
}

// JSON exports and database views replace their contents. Append-only logs
// commit the byte after the last complete record, including its LF if present.
// A log stops before the first record dated after `ctx.until`, so that a later
// end can continue from there. `clipped` says that it did.
export function parseLog(path, cursor, ctx, visit, { snapshot } = {}) {
  const full = snapshot || path.endsWith(".json");
  let offset = full ? 0 : (cursor?.byteOffset ?? cursor?.byte_offset ?? 0);
  let data, document;
  try {
    if (snapshot) document = snapshot();
    else {
      const chunk = tail(path, offset);
      if (!chunk) return unavailable();
      ({ data, offset } = chunk);
      if (full) document = json(data.toString("utf8"));
    }
  } catch {
    return unavailable();
  }
  if (full && !document) {
    const result = unavailable();
    // An exporter may still be writing this document. Keep its temporary
    // status in the replaceable cursor so no empty hour survives completion.
    if (data)
      result.nextCursor = {
        byteOffset: 0,
        lastMessageId: null,
        extra: { source: result.source },
      };
    return result;
  }
  const prior = cursor?.extra ?? cursor?.extraJson ?? cursor?.extra_json;
  const state = offset
    ? ((typeof prior === "string" ? json(prior) : structuredClone(prior)) ?? {})
    : {};
  delete state.source;
  const log = events(path, ctx, state, full ? ctx.until : undefined);
  if (offset) log.messageId = cursor?.lastMessageId ?? cursor?.last_message_id;
  const dated = (row) =>
    timestamp(
      row?.timestamp ??
        row?.ts ??
        row?.created_at ??
        row?.recorded_at ??
        row?.time?.created
    );
  function accept(row, ref) {
    if (!row || typeof row !== "object") return;
    log.ref = String(ref);
    // An undated record belongs with the one before it, not with the start.
    log.ts = state.ts =
      dated(row) ?? state.ts ?? ctx.startedAt ?? "1970-01-01T00:00:00.000Z";
    visit(row, log);
  }
  if (full) {
    accept(document, 0);
    return log.result(data?.length ?? 0);
  }
  let start = 0;
  let clipped = false;
  while (start < data.length) {
    const lf = data.indexOf(10, start);
    const line = data.toString("utf8", start, lf < 0 ? data.length : lf);
    const row = json(line);
    if (lf < 0 && row === undefined) break;
    clipped = Date.parse(dated(row)) > Date.parse(ctx.until);
    if (clipped) break;
    accept(row, offset + start);
    start = lf < 0 ? data.length : lf + 1;
  }
  return { ...log.result(offset + start), clipped };
}
