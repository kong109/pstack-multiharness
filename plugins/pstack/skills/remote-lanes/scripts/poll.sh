#!/usr/bin/env bash
set -u

script_name=$(basename "$0")
unknown_start="-"

usage() {
  printf 'Usage: %s [--run <id>] [--runs-dir <dir>] <state-dir> <project-dir> <handle-prefix> <max-minutes> <interval-seconds> [host...]\n' "$0" >&2
  printf '       %s --check <state-dir>\n' "$0" >&2
  exit 2
}

# Linux keeps the start of a process as a tick count that never changes. Its ps derives a date from
# that count and the boot time, and the date moves when the clock is set, so read the count there.
process_start() {
  local stat out fields
  if [ -r "/proc/$1/stat" ]; then
    IFS= read -r stat < "/proc/$1/stat" 2>/dev/null || return 1
    read -r -a fields <<< "${stat##*) }"
    [ -n "${fields[19]:-}" ] || return 1
    printf 'tick%s\n' "${fields[19]}"
    return 0
  fi
  out=$(LC_ALL=C TZ=UTC ps -o lstart= -p "$1" 2>/dev/null) || return 1
  read -r -a fields <<< "$out"
  [ "${#fields[@]}" -gt 0 ] || return 1
  local IFS=_
  printf '%s\n' "${fields[*]}"
}

process_defunct() {
  local stat
  if [ -r "/proc/$1/stat" ]; then
    IFS= read -r stat < "/proc/$1/stat" 2>/dev/null || return 1
    stat="${stat##*) }"
  else
    stat=$(ps -o stat= -p "$1" 2>/dev/null) || return 1
    read -r stat <<< "$stat"
  fi
  [[ "$stat" == Z* ]]
}

read_heartbeat() {
  local dir="$1" ts interval pid start cycle
  hb_age=0
  hb_limit=0
  hb_pid=""
  hb_start=""
  [ -f "$dir/poll-heartbeat" ] || return 1
  read -r ts interval pid start < "$dir/poll-heartbeat" || return 1
  [[ "$ts" =~ ^[0-9]+$ && "$interval" =~ ^[0-9]+$ && "$pid" =~ ^[1-9][0-9]*$ ]] || return 1
  if { read -r cycle < "$dir/poll-cycle.$pid"; } 2>/dev/null && [[ "$cycle" =~ ^[0-9]+$ ]]; then
    ts="$cycle"
  fi
  hb_age=$(( $(date +%s) - 10#$ts ))
  [ "$hb_age" -lt 0 ] && hb_age=0
  hb_limit=$(( 10#$interval * 3 ))
  [ "$hb_limit" -lt 180 ] && hb_limit=180
  hb_pid="$pid"
  hb_start="$start"
}

watcher_process() {
  local pid="$1" start="$2" args
  [ -n "$start" ] || return 1
  if ps -o args= -p "$$" >/dev/null 2>&1; then
    args=$(ps -o args= -p "$pid" 2>/dev/null) || return 1
    [[ "$args" == *"$script_name"* ]] || return 1
  else
    kill -0 "$pid" 2>/dev/null || return 1
    ! process_defunct "$pid" || return 1
  fi
  [ "$start" = "$unknown_start" ] || [ "$(process_start "$pid")" = "$start" ]
}

exit_recorded() {
  local dir="$1" pid start
  exit_reason=""
  { read -r _ exit_reason pid start < "$dir/poll-exit"; } 2>/dev/null || return 1
  [ -n "$hb_pid" ] && [ "$pid" = "$hb_pid" ] && [ "$start" = "$hb_start" ]
}

watcher_live() {
  local dir="$1"
  read_heartbeat "$dir" && ! exit_recorded "$dir" && [ "$hb_age" -lt "$hb_limit" ] && watcher_process "$hb_pid" "$hb_start"
}

print_audit_order() {
  local dir="$1" restart_cmd
  printf 'Audit every lane and every open pull request now, then start the watcher again.\n'
  if [ -f "$dir/poll-command" ] && IFS= read -r restart_cmd < "$dir/poll-command" && [ -n "$restart_cmd" ]; then
    printf '  %s\n' "$restart_cmd"
  fi
}

check_watcher() {
  local dir="$1" age_mins
  if watcher_live "$dir"; then
    printf 'LIVE: last cycle %ss ago\n' "$hb_age"
    exit 0
  fi
  age_mins=$(( hb_age / 60 ))
  if [ ! -f "$dir/poll-heartbeat" ]; then
    printf 'STALE: no watcher has run in %s\n' "$dir"
  elif exit_recorded "$dir"; then
    printf 'STALE: last cycle %sm ago. The watcher exited after %s and was not started again.\n' "$age_mins" "$exit_reason"
  else
    printf 'STALE: last cycle %sm ago. The watcher stopped without exiting.\n' "$age_mins"
  fi
  print_audit_order "$dir"
  exit 1
}

if [ "${1:-}" = "--check" ]; then
  if [ "$#" -ne 2 ] || [ -z "${2:-}" ]; then
    usage
  fi
  check_watcher "$2"
fi

script_dir=$(cd "$(dirname "$0")" && pwd)
pr_landing="$script_dir/../../poteto-mode/scripts/pr-landing.mjs"
ledger="$script_dir/../../poteto-mode/scripts/ledger.mjs"
printf -v restart_cmd 'bash %q' "$script_dir/$script_name"
for arg in "$@"; do
  printf -v restart_cmd '%s %q' "$restart_cmd" "$arg"
done

run_id=""
runs_dir=""
args=()
while [ "$#" -gt 0 ]; do
  case "$1" in
    --run|--runs-dir)
      [[ -n "${2:-}" && "$2" != --* ]] || usage
      if [ "$1" = --run ]; then run_id="$2"; else runs_dir="$2"; fi
      shift ;;
    --*) usage ;;
    *) args+=("$1") ;;
  esac
  shift
done
[ "${#args[@]}" -ge 5 ] || usage
set -- "${args[@]}"

state_dir="$1"
proj_dir="$2"
prefix="$3"
max_mins="$4"
interval="$5"
shift 5

if [ -z "$state_dir" ] || [ -z "$proj_dir" ] || [ -z "$prefix" ]; then
  usage
fi
if ! [[ "$max_mins" =~ ^[0-9]+$ ]] || ! [[ "$interval" =~ ^[0-9]+$ ]]; then
  usage
fi
if ! [[ "$prefix" =~ ^[A-Za-z0-9._-]+$ ]]; then
  printf 'The handle prefix may hold only letters, digits, dots, underscores and hyphens.\n' >&2
  usage
fi
max_mins=$((10#$max_mins))
interval=$((10#$interval))

print_not_watching() {
  printf 'NOT WATCHING NOW. Start the watcher again before you act on this:\n'
  printf '  %s\n' "$restart_cmd"
}

die() {
  print_not_watching
  exit 1
}

self_start=$(process_start "$$") || self_start="$unknown_start"

write_heartbeat() {
  local tmp="$state_dir/poll-heartbeat.tmp.$$"
  printf '%s %s %s %s\n' "$(date +%s)" "$interval" "$$" "$self_start" > "$tmp" && mv "$tmp" "$state_dir/poll-heartbeat"
}

write_cycle() {
  local tmp="$state_dir/poll-cycle.tmp.$$"
  printf '%s\n' "$(date +%s)" > "$tmp" && mv "$tmp" "$state_dir/poll-cycle.$$"
}

write_baseline() {
  local tmp="$state_dir/poll-prev.tmp.$$"
  printf '%s\n' "$1" > "$tmp" && mv "$tmp" "$state_dir/poll-prev.$$"
}

inherit_baseline() {
  local from="$state_dir/poll-prev.$hb_pid" tmp="$state_dir/poll-prev.tmp.$$"
  { [ -n "$hb_pid" ] && [ -e "$from" ]; } || from="$state_dir/poll-prev"
  [ "$from" != "$state_dir/poll-prev.$$" ] || return 0
  if [ -e "$from" ]; then
    cat "$from" > "$tmp" && mv "$tmp" "$state_dir/poll-prev.$$"
  else
    write_baseline ""
  fi
}

write_exit() {
  local reason="$1" tmp="$state_dir/poll-exit.tmp.$$"
  printf '%s %s %s %s\n' "$(date +%s)" "$reason" "$$" "$self_start" > "$tmp" && mv "$tmp" "$state_dir/poll-exit"
}

lock_start() {
  local lock="$state_dir/poll-start" abandoned_after=10 tries=0 held
  until ( set -o noclobber; printf '%s\n' "$(date +%s)" > "$lock" ) 2>/dev/null; do
    tries=$((tries + 1))
    [ "$tries" -lt 100 ] || return 1
    held=""
    IFS= read -r held < "$lock" 2>/dev/null || true
    if [[ "$held" =~ ^[0-9]+$ ]]; then
      if [ $(( $(date +%s) - 10#$held )) -gt "$abandoned_after" ]; then
        rm -f "$lock"
        continue
      fi
    elif [ "$tries" -ge 10 ]; then
      rm -f "$lock"
      continue
    fi
    sleep 0.2 2>/dev/null || sleep 1
  done
}

claim_state() {
  local result=0 other
  lock_start || return 1
  if watcher_live "$state_dir"; then
    result=2
  elif inherit_baseline && printf '%s\n' "$restart_cmd" > "$state_dir/poll-command" && rm -f "$state_dir/poll-exit" && write_cycle && write_heartbeat; then
    for other in "$state_dir"/poll-cycle.[0-9]* "$state_dir"/poll-prev.[0-9]* "$state_dir"/poll-pr-error.[0-9]*; do
      kill -0 "${other##*.}" 2>/dev/null || rm -f "$other"
    done
    rm -f "$state_dir/poll-prev"
  else
    result=1
  fi
  rm -f "$state_dir/poll-start"
  return "$result"
}

replaced() {
  read_heartbeat "$state_dir" && [ "$hb_pid" != "$$" ]
}

yield() {
  watcher_live "$state_dir" || die
  printf 'ALREADY WATCHING pid %s\n' "$hb_pid"
  exit 0
}

yield_if_replaced() {
  replaced || return 0
  yield
}

write_exit_or_yield() {
  trap '' TERM HUP INT
  yield_if_replaced
  { [ "$#" -lt 2 ] || write_baseline "$2"; } && write_exit "$1" && return
  die
}

stop_on_signal() {
  trap '' TERM HUP INT
  [ -n "$sleep_pid" ] && kill "$sleep_pid" 2>/dev/null
  if ! replaced; then
    write_exit "SIG$1"
    print_not_watching
  elif watcher_live "$state_dir"; then
    printf 'ALREADY WATCHING pid %s\n' "$hb_pid"
  else
    print_not_watching
  fi
  exit $((128 + $2))
}

lane_status() {
  node --input-type=module - "$ledger" "$proj_dir" "$prefix" "$run_id" "$runs_dir" "$@" <<'JS'
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [ledger, cwd, prefix, runId, runsDir, ...hosts] = process.argv.slice(2);
const { readRun, resolveCurrentRun, sqliteAvailable } = await import(pathToFileURL(ledger));
const current = resolveCurrentRun({ cwd, runId, runsDir });
if (!current || !sqliteAvailable()) process.exit(0);

// A project pointer can name a child. The watcher needs the entire run.
const scope = { runId: current.runId, runsDir: resolve(current.runsDir) };
if (hosts.length) {
  execFileSync(process.execPath, [
    ledger, "pull", "--live", "--run", scope.runId, "--runs-dir", scope.runsDir,
    ...hosts.flatMap(host => ["--host", host]),
  ], { cwd, stdio: ["ignore", "ignore", "inherit"] });
}
const { lane_status, sync_watermarks, agents } = readRun(scope);
const agentHosts = new Map(agents.map(row => [row.agent_id, row.host]));
const events = lane_status.filter(row => row.handle.startsWith(prefix));
// readRun returns primary-key order, so ties keep their event ID order.
events.sort((a, b) => a.ts.localeCompare(b.ts));
const line = text => console.log(text.replace(/[\r\n]+/g, " "));
for (const { host, agent_id, handle, kind, detail } of events) {
  const source = host || agentHosts.get(agent_id) || "local";
  line(`${source}:${handle} ${kind}${detail ? " " + detail : ""}`);
}
for (const { host, status, last_sync_at } of sync_watermarks) {
  if (status === "unreachable") line(`UNREACHABLE ${host} ${last_sync_at ?? "never"}`);
}
JS
}

snap() {
  local handle status_lines url pr_lines pr_code
  local pr_urls=()

  status_lines=$(lane_status "$@") || return 1

  if [ -n "$status_lines" ]; then
    printf '%s\n' "$status_lines"
  fi

  printf 'WAITING:\n'
  (
    cd "$proj_dir" 2>/dev/null || exit 0
    lane status 2>/dev/null | awk -v p="$prefix" '
      {
        h = $1
        sub(/@.*/, "", h)
        status = ($2 ~ /^\(/ ? $3 : $2)
        if ($1 != "NAME" && $1 != "WORKTREE" && $1 != "No" && index(h, p) == 1 && status == "waiting") {
          print $1, status
        }
      }
    '
  )

  printf 'DIALOGS:\n'
  (
    cd "$proj_dir" 2>/dev/null || exit 0
    while IFS= read -r handle; do
      [ -n "$handle" ] || continue
      if lane capture "$handle" -n 25 2>/dev/null | grep -qE 'Esc to cancel|Enter to confirm|Do you want to'; then
        printf '%s dialog\n' "$handle"
      fi
    done < <(
      lane status 2>/dev/null | awk -v p="$prefix" '
        {
          h = $1
          sub(/@.*/, "", h)
          if ($1 != "NAME" && $1 != "WORKTREE" && $1 != "No" && index(h, p) == 1) {
            print h
          }
        }
      '
    )
  )

  printf 'PRS:\n'
  if [ -n "$status_lines" ]; then
    while IFS= read -r url; do
      [ -n "$url" ] && pr_urls+=("$url")
    done < <(
      printf '%s\n' "$status_lines" \
        | grep -oE 'https://github\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+/pull/[1-9][0-9]{0,14}' \
        | LC_ALL=C sort -u
    )
  fi
  [ "${#pr_urls[@]}" -gt 0 ] || return 0
  if ! command -v node >/dev/null 2>&1 || [ ! -f "$pr_landing" ]; then
    printf 'PRS UNREADABLE: node and %s are needed to read pull request state\n' "$pr_landing"
    return 0
  fi
  pr_lines=$(node "$pr_landing" status --carry "$state_dir/poll-prev.$$" "${pr_urls[@]}" 2>"$state_dir/poll-pr-error.$$")
  pr_code=$?
  if [ "$pr_code" -eq 0 ]; then
    [ -z "$pr_lines" ] || printf '%s\n' "$pr_lines"
  else
    printf 'PRS UNREADABLE: pr-landing.mjs status exited %s: %s\n' "$pr_code" "$(grep -m 1 . "$state_dir/poll-pr-error.$$" 2>/dev/null)"
  fi
}

wake_key() {
  sed -E \
    -e '/^pr /s/ review=[^ ]+//' \
    -e '/^pr /s/ head=[^ ]+ ci=[^ ]+//' \
    -e '/^pr /s/ retried=[0-9]+ retried-ids=[^ ]+$//'
}

green_heads() {
  sed -n -E 's/^pr ([^ ]+) .* head=([^ ]+) ci=success( .*)?$/\1 \2/p' | LC_ALL=C sort -u
}

turned_green() {
  LC_ALL=C comm -13 <(printf '%s\n' "$prev_snap" | green_heads) <(printf '%s\n' "$cur_snap" | green_heads)
}

retried_ids() {
  awk '$1 == "pr" && $NF ~ /^retried-ids=/ {
    n = split(substr($NF, 13), ids, ",")
    for (i = 1; i <= n; i++) print $2, ids[i]
  }' | LC_ALL=C sort -u
}

newly_retried() {
  LC_ALL=C comm -13 <(printf '%s\n' "$prev_snap" | retried_ids) <(printf '%s\n' "$cur_snap" | retried_ids)
}

mkdir -p "$state_dir" || die

claim_state
case "$?" in
  0) ;;
  2)
    printf 'ALREADY WATCHING pid %s\n' "$hb_pid"
    exit 0
    ;;
  *) die ;;
esac

sleep_pid=""
trap 'stop_on_signal TERM 15' TERM
trap 'stop_on_signal HUP 1' HUP
trap 'stop_on_signal INT 2' INT

prev_snap=$(cat "$state_dir/poll-prev.$$") || die

prev_key=$(printf '%s\n' "$prev_snap" | wake_key)

end_ts=$(( $(date +%s) + max_mins * 60 ))
while [ "$(date +%s)" -lt "$end_ts" ]; do
  yield_if_replaced
  write_cycle || die
  cur_snap=$(snap "$@") || die
  yield_if_replaced
  if [ "$(printf '%s\n' "$cur_snap" | wake_key)" != "$prev_key" ] || [ -n "$(turned_green)" ] || [ -n "$(newly_retried)" ]; then
    write_exit_or_yield "CHANGED" "$cur_snap"
    printf 'CHANGED at %s\n' "$(date '+%H:%M')"
    diff <(printf '%s\n' "$prev_snap") <(printf '%s\n' "$cur_snap") | grep '^[<>]' || true
    print_not_watching
    exit 0
  fi
  sleep "$interval" &
  sleep_pid=$!
  wait "$sleep_pid"
  sleep_pid=""
done

write_exit_or_yield "NO-CHANGE"
printf 'NO CHANGE after %sm at %s\n' "$max_mins" "$(date '+%H:%M')"
print_not_watching
