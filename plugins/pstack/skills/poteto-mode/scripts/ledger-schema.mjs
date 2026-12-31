export const SCHEMA_VERSION = 1;

function table(primaryKey, ...fields) {
  const keys = primaryKey.split(" ");
  const definitions = [
    ...fields,
    "updated_at TEXT NOT NULL",
    "seq_ms INTEGER NOT NULL",
  ];
  const columns = definitions.map((field) => field.split(" ")[0]);
  const integers = new Set(
    columns.filter((_, i) => definitions[i].includes(" INTEGER"))
  );
  return { keys, columns, definitions, integers };
}

export const TABLES = {
  runs: table(
    "run_id",
    "run_id TEXT NOT NULL",
    "repo TEXT",
    "root_agent_id TEXT",
    "started_at TEXT NOT NULL",
    "ended_at TEXT",
    "workflow_tags TEXT NOT NULL DEFAULT '[]'",
    "status TEXT NOT NULL DEFAULT 'active'",
    "host TEXT"
  ),
  agents: table(
    "agent_id",
    "agent_id TEXT NOT NULL",
    "run_id TEXT NOT NULL",
    "parent_id TEXT",
    "kind TEXT NOT NULL",
    "role TEXT",
    "coordinates INTEGER NOT NULL DEFAULT 0",
    "requested_harness TEXT",
    "requested_model TEXT",
    "requested_effort TEXT",
    "sheet_model TEXT",
    "sheet_effort TEXT",
    "actual_harness TEXT",
    "actual_model TEXT",
    "actual_effort TEXT",
    "host TEXT",
    "worktree TEXT",
    "lane TEXT",
    "issue_num INTEGER",
    "pr_num INTEGER",
    "session_id TEXT",
    "transcript_path TEXT",
    "started_at TEXT NOT NULL",
    "finished_at TEXT",
    "outcome TEXT",
    "verdict TEXT"
  ),
  usage_buckets: table(
    "agent_id model effort hour",
    "agent_id TEXT NOT NULL",
    "model TEXT NOT NULL",
    "effort TEXT NOT NULL DEFAULT ''",
    "hour TEXT NOT NULL",
    "calls INTEGER NOT NULL DEFAULT 0",
    "input_tokens INTEGER",
    "output_tokens INTEGER",
    "cache_read_tokens INTEGER",
    "cache_write_tokens INTEGER",
    "source TEXT NOT NULL"
  ),
  tool_calls: table(
    "call_id",
    "call_id TEXT NOT NULL",
    "run_id TEXT NOT NULL",
    "agent_id TEXT NOT NULL",
    "ts TEXT NOT NULL",
    "tool_name TEXT NOT NULL",
    "target_summary TEXT",
    "status TEXT NOT NULL",
    "exit_code INTEGER",
    "duration_ms INTEGER",
    "error_preview TEXT",
    "transcript_path TEXT",
    "transcript_ref TEXT"
  ),
  errors: table(
    "error_id",
    "error_id TEXT NOT NULL",
    "run_id TEXT NOT NULL",
    "agent_id TEXT NOT NULL",
    "ts TEXT NOT NULL",
    "category TEXT NOT NULL",
    "message_preview TEXT NOT NULL",
    "detail_preview TEXT",
    "tool_call_id TEXT",
    "transcript_path TEXT",
    "transcript_ref TEXT"
  ),
  hook_events: table(
    "event_id",
    "event_id TEXT NOT NULL",
    "run_id TEXT NOT NULL",
    "agent_id TEXT NOT NULL",
    "ts TEXT NOT NULL",
    "harness TEXT NOT NULL",
    "hook_event TEXT NOT NULL",
    "hook_name TEXT NOT NULL",
    "status TEXT NOT NULL",
    "exit_code INTEGER",
    "duration_ms INTEGER",
    "stderr_preview TEXT"
  ),
  issue_synopses: table(
    "run_id issue_num",
    "run_id TEXT NOT NULL",
    "issue_num INTEGER NOT NULL",
    "agent_id TEXT",
    "repo TEXT",
    "title TEXT",
    "problem TEXT",
    "root_cause TEXT",
    "solution TEXT",
    "files_json TEXT",
    "tests_json TEXT",
    "gate TEXT",
    "source TEXT"
  ),
  pr_links: table(
    "run_id repo pr_num round",
    "run_id TEXT NOT NULL",
    "repo TEXT NOT NULL",
    "pr_num INTEGER NOT NULL",
    "round INTEGER NOT NULL DEFAULT 1",
    "issue_num INTEGER",
    "kind TEXT NOT NULL",
    "writer_agent_id TEXT",
    "coordinator_agent_id TEXT",
    "branch TEXT",
    "head_sha TEXT",
    "ts TEXT NOT NULL"
  ),
  pr_outcomes: table(
    "run_id repo pr_num",
    "run_id TEXT NOT NULL",
    "repo TEXT NOT NULL",
    "pr_num INTEGER NOT NULL",
    "title TEXT",
    "state TEXT",
    "opened_at TEXT",
    "merged_at TEXT",
    "closed_at TEXT",
    "gate_failed INTEGER NOT NULL DEFAULT 0",
    "review_failed INTEGER NOT NULL DEFAULT 0",
    "queue_failed INTEGER NOT NULL DEFAULT 0",
    "flaky_failed INTEGER NOT NULL DEFAULT 0",
    "failure_causes_json TEXT NOT NULL DEFAULT '[]'",
    "timeline_json TEXT NOT NULL DEFAULT '[]'",
    "fetched_at TEXT NOT NULL"
  ),
  decisions: table(
    "decision_id",
    "decision_id TEXT NOT NULL",
    "run_id TEXT NOT NULL",
    "agent_id TEXT NOT NULL",
    "ts TEXT NOT NULL",
    "phase TEXT NOT NULL",
    "decision TEXT NOT NULL",
    "why TEXT NOT NULL",
    "evidence TEXT NOT NULL",
    "result TEXT NOT NULL"
  ),
  tackle_runs: table(
    "run_id",
    "run_id TEXT NOT NULL",
    "repo TEXT NOT NULL",
    "base_branch TEXT",
    "run_branch TEXT",
    "worktree_dir TEXT",
    "started_at TEXT NOT NULL",
    "issues_json TEXT NOT NULL DEFAULT '[]'",
    "abort_json TEXT",
    "landing_json TEXT",
    "final_json TEXT",
    "noteworthy_json TEXT NOT NULL DEFAULT '[]'",
    "claim_holder TEXT",
    "claim_since TEXT"
  ),
  tackle_rounds: table(
    "run_id issue_num round kind",
    "run_id TEXT NOT NULL",
    "issue_num INTEGER NOT NULL",
    "round INTEGER NOT NULL",
    "kind TEXT NOT NULL",
    "payload_json TEXT NOT NULL",
    "ts TEXT NOT NULL"
  ),
  lane_status: table(
    "event_id",
    "event_id TEXT NOT NULL",
    "run_id TEXT NOT NULL",
    "agent_id TEXT",
    "handle TEXT NOT NULL",
    "host TEXT",
    "kind TEXT NOT NULL",
    "detail TEXT",
    "ts TEXT NOT NULL"
  ),
  sync_watermarks: table(
    "run_id host",
    "run_id TEXT NOT NULL",
    "host TEXT NOT NULL",
    "last_sync_at TEXT",
    "last_cursor TEXT",
    "status TEXT NOT NULL DEFAULT 'ok'",
    "error TEXT"
  ),
  ingest_cursors: table(
    "agent_id transcript_path",
    "agent_id TEXT NOT NULL",
    "transcript_path TEXT NOT NULL",
    "byte_offset INTEGER NOT NULL DEFAULT 0",
    "last_message_id TEXT",
    "extra_json TEXT"
  ),
};

const metadata = table("key", "key TEXT NOT NULL", "value TEXT NOT NULL");

export const SCHEMA_SQL = Object.entries({ schema_meta: metadata, ...TABLES })
  .map(
    ([name, { definitions, keys }]) =>
      `CREATE TABLE IF NOT EXISTS ${name} (
      ${definitions.join(",\n      ")},
      PRIMARY KEY (${keys})
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS ${name}_updated ON ${name} (updated_at);`
  )
  .join("\n");
