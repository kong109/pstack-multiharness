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
max_mins=$((10#$max_mins))
interval=$((10#$interval))

snap() {
  local host handle
  for host in "$@"; do
    ssh -o BatchMode=yes -o ConnectTimeout=15 "$host" sh -s -- "$host" <<'EOF' 2>/dev/null || printf 'UNREACHABLE %s\n' "$host"
h="$1"
for f in "$HOME"/lanes/*.status; do
  if [ -f "$f" ]; then
    b=$(basename "$f")
    while IFS= read -r line || [ -n "$line" ]; do
      printf '%s:%s %s\n' "$h" "$b" "$line"
    done < "$f"
  fi
done
EOF
  done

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
}

mkdir -p "$state_dir" || exit 1
prev_snap=""
if [ -f "$state_dir/poll-prev" ]; then
  prev_snap=$(cat "$state_dir/poll-prev") || exit 1
fi

end_ts=$(( $(date +%s) + max_mins * 60 ))
while [ "$(date +%s)" -lt "$end_ts" ]; do
  cur_snap=$(snap "$@")
  if [ "$cur_snap" != "$prev_snap" ]; then
    printf '%s\n' "$cur_snap" > "$state_dir/poll-prev" || exit 1
    printf 'CHANGED at %s\n' "$(date '+%H:%M')"
    diff <(printf '%s\n' "$prev_snap") <(printf '%s\n' "$cur_snap") | grep '^[<>]' || true
    exit 0
  fi
  sleep "$interval"
done

printf 'NO CHANGE after %sm at %s\n' "$max_mins" "$(date '+%H:%M')"
