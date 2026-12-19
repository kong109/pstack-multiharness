#!/usr/bin/env bash
set -u

usage() {
  printf 'Usage: %s <state-dir> <project-dir> <handle-prefix> <max-minutes> <interval-seconds> [ssh-host...]\n' "$0" >&2
  printf '       %s --check <state-dir>\n' "$0" >&2
  exit 2
}

read_live_pid() {
  local dir="$1" hb_file exit_file hb_ts hb_interval hb_pid now_ts age threshold
  hb_file="$dir/poll-heartbeat"
  exit_file="$dir/poll-exit"
  [ ! -f "$exit_file" ] || return 1
  [ -f "$hb_file" ] || return 1
  read -r hb_ts hb_interval hb_pid < "$hb_file" || return 1
  if ! [[ "$hb_ts" =~ ^[0-9]+$ ]] || ! [[ "$hb_interval" =~ ^[0-9]+$ ]] || ! [[ "$hb_pid" =~ ^[0-9]+$ ]]; then
    return 1
  fi
  hb_ts=$((10#$hb_ts))
  hb_interval=$((10#$hb_interval))
  hb_pid=$((10#$hb_pid))
  [ "$hb_pid" -gt 0 ] || return 1
  now_ts=$(date +%s)
  age=$(( now_ts - hb_ts ))
  [ "$age" -lt 0 ] && age=0
  threshold=$(( hb_interval * 3 ))
  [ "$threshold" -lt 180 ] && threshold=180
  [ "$age" -lt "$threshold" ] || return 1
  kill -0 "$hb_pid" 2>/dev/null || return 1
  printf '%s\n' "$hb_pid"
}

print_audit_order() {
  local dir="$1" restart_cmd
  printf 'Audit every lane and every open pull request now, then start the watcher again.\n'
  if [ -f "$dir/poll-command" ] && IFS= read -r restart_cmd < "$dir/poll-command" && [ -n "$restart_cmd" ]; then
    printf '  %s\n' "$restart_cmd"
  fi
}

check_watcher() {
  local dir="$1" hb_file exit_file hb_ts hb_interval hb_pid now_ts age age_mins threshold exit_reason
  hb_file="$dir/poll-heartbeat"
  exit_file="$dir/poll-exit"
  if [ ! -f "$hb_file" ]; then
    printf 'STALE: no watcher has run in %s\n' "$dir"
    print_audit_order "$dir"
    exit 1
  fi

  hb_ts=""
  hb_interval=""
  hb_pid=""
  read -r hb_ts hb_interval hb_pid < "$hb_file" || true

  now_ts=$(date +%s)
  age=0
  age_mins=0
  if [[ "$hb_ts" =~ ^[0-9]+$ ]] && [[ "$hb_interval" =~ ^[0-9]+$ ]] && [[ "$hb_pid" =~ ^[0-9]+$ ]]; then
    hb_ts=$((10#$hb_ts))
    hb_interval=$((10#$hb_interval))
    hb_pid=$((10#$hb_pid))
    age=$(( now_ts - hb_ts ))
    [ "$age" -lt 0 ] && age=0
    age_mins=$(( age / 60 ))
    threshold=$(( hb_interval * 3 ))
    [ "$threshold" -lt 180 ] && threshold=180
    if [ ! -f "$exit_file" ] && [ "$age" -lt "$threshold" ] && [ "$hb_pid" -gt 0 ] && kill -0 "$hb_pid" 2>/dev/null; then
      printf 'LIVE: last cycle %ss ago\n' "$age"
      exit 0
    fi
  fi

  if [ -f "$exit_file" ]; then
    exit_reason=""
    read -r _ exit_reason < "$exit_file" || true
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

if [ "$#" -lt 5 ]; then
  usage
fi

script_dir=$(cd "$(dirname "$0")" && pwd)
pr_landing="$script_dir/../../poteto-mode/scripts/pr-landing.mjs"
printf -v restart_cmd 'bash %q' "$script_dir/$(basename "$0")"
for arg in "$@"; do
  printf -v restart_cmd '%s %q' "$restart_cmd" "$arg"
done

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

write_heartbeat() {
  local tmp="$state_dir/poll-heartbeat.tmp.$$"
  printf '%s %s %s\n' "$(date +%s)" "$interval" "$$" > "$tmp" && mv "$tmp" "$state_dir/poll-heartbeat"
}

write_exit() {
  local reason="$1" tmp="$state_dir/poll-exit.tmp.$$"
  printf '%s %s\n' "$(date +%s)" "$reason" > "$tmp" && mv "$tmp" "$state_dir/poll-exit"
}

snap() {
  local host handle f b line status_lines url
  local pr_urls=()

  status_lines=$(
    for f in "$HOME"/lanes/"$prefix"*.status; do
      if [ -f "$f" ]; then
        b=$(basename "$f")
        while IFS= read -r line || [ -n "$line" ]; do
          printf 'local:%s %s\n' "$b" "$line"
        done < "$f"
      fi
    done

    for host in "$@"; do
      ssh -o BatchMode=yes -o ConnectTimeout=15 "$host" sh -s -- "$host" "$prefix" <<'EOF' 2>/dev/null || printf 'UNREACHABLE %s\n' "$host"
h="$1"
p="$2"
for f in "$HOME"/lanes/"$p"*.status; do
  if [ -f "$f" ]; then
    b=$(basename "$f")
    while IFS= read -r line || [ -n "$line" ]; do
      printf '%s:%s %s\n' "$h" "$b" "$line"
    done < "$f"
  fi
done
EOF
    done
  )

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
        | grep -oE 'https://github\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+/pull/[0-9]+' \
        | LC_ALL=C sort -u
    )
  fi
  if [ "${#pr_urls[@]}" -gt 0 ] && command -v node >/dev/null 2>&1 && [ -f "$pr_landing" ]; then
    node "$pr_landing" status --carry "$state_dir/poll-prev" "${pr_urls[@]}" 2>/dev/null || true
  fi
}

wake_key() {
  sed -E \
    -e '/^pr /s/ review=[^ ]+//' \
    -e '/^pr /s/ head=([^ ]+) ci=success/ ci=success@\1/' \
    -e '/^pr /s/ head=[^ ]+ ci=[^ ]+//'
}

mkdir -p "$state_dir" || exit 1

if live_pid=$(read_live_pid "$state_dir"); then
  printf 'ALREADY WATCHING pid %s\n' "$live_pid"
  exit 0
fi

prev_snap=""
if [ -f "$state_dir/poll-prev" ]; then
  prev_snap=$(cat "$state_dir/poll-prev") || exit 1
elif [ -e "$state_dir/poll-prev" ]; then
  exit 1
fi

prev_key=$(printf '%s\n' "$prev_snap" | wake_key)

printf '%s\n' "$restart_cmd" > "$state_dir/poll-command" || exit 1
rm -f "$state_dir/poll-exit"
write_heartbeat || exit 1

end_ts=$(( $(date +%s) + max_mins * 60 ))
while [ "$(date +%s)" -lt "$end_ts" ]; do
  write_heartbeat || exit 1
  cur_snap=$(snap "$@")
  if [ "$(printf '%s\n' "$cur_snap" | wake_key)" != "$prev_key" ]; then
    printf '%s\n' "$cur_snap" > "$state_dir/poll-prev" || exit 1
    write_exit "CHANGED" || exit 1
    printf 'CHANGED at %s\n' "$(date '+%H:%M')"
    diff <(printf '%s\n' "$prev_snap") <(printf '%s\n' "$cur_snap") | grep '^[<>]' || true
    print_not_watching
    exit 0
  fi
  sleep "$interval"
done

write_exit "NO-CHANGE" || exit 1
printf 'NO CHANGE after %sm at %s\n' "$max_mins" "$(date '+%H:%M')"
print_not_watching
