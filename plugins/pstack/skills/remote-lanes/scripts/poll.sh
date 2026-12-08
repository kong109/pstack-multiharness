#!/usr/bin/env bash
set -u

usage() {
  printf 'Usage: %s <state-dir> <project-dir> <handle-prefix> <max-minutes> <interval-seconds> [ssh-host...]\n' "$0" >&2
  exit 2
}

if [ "$#" -lt 5 ]; then
  usage
fi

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

snap() {
  local host handle
  for host in "$@"; do
    ssh -o BatchMode=yes -o ConnectTimeout=15 "$host" sh -s -- "$host" <<'EOF' 2>/dev/null || printf 'UNREACHABLE %s\n' "$host"
h="$1"
for f in "$HOME"/lanes/*.status; do
  if [ -f "$f" ]; then
    printf '%s:%s\n' "$h" "$(basename "$f")"
    cat "$f"
  fi
done
EOF
  done

  printf 'WAITING:\n'
  (
    cd "$proj_dir" 2>/dev/null || exit 0
    lane status 2>/dev/null | awk -v p="$prefix" '
      $1 != "NAME" && $1 != "WORKTREE" && $1 != "No" && index($1, p) == 1 && $2 == "waiting" {
        print $1, $2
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
        $1 != "NAME" && $1 != "WORKTREE" && $1 != "No" && index($1, p) == 1 {
          sub(/@.*/, "", $1)
          print $1
        }
      '
    )
  )
}

mkdir -p "$state_dir"
prev_snap=""
if [ -f "$state_dir/poll-prev" ]; then
  prev_snap=$(cat "$state_dir/poll-prev")
fi

end_ts=$(( $(date +%s) + max_mins * 60 ))
while [ "$(date +%s)" -lt "$end_ts" ]; do
  cur_snap=$(snap "$@")
  if [ "$cur_snap" != "$prev_snap" ]; then
    printf '%s\n' "$cur_snap" > "$state_dir/poll-prev"
    printf 'CHANGED at %s\n' "$(date '+%H:%M')"
    diff <(printf '%s\n' "$prev_snap") <(printf '%s\n' "$cur_snap") | grep '^[<>]' || true
    exit 0
  fi
  sleep "$interval"
done

printf 'NO CHANGE after %sm at %s\n' "$max_mins" "$(date '+%H:%M')"
