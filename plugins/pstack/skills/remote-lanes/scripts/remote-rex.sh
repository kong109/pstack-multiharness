#!/usr/bin/env bash
set -u

usage() {
  printf 'Usage: %s <ssh-host> capture <handle> [lines]\n       %s <ssh-host> send <handle> <text>\n' "$0" "$0" >&2
  exit 2
}

if [ "$#" -lt 3 ]; then
  usage
fi

host="$1"
op="$2"
handle="$3"

if [ -z "$host" ] || [ -z "$handle" ]; then
  usage
fi

case "$op" in
  capture)
    if [ "$#" -gt 4 ]; then
      usage
    fi
    arg="${4:-30}"
    if ! [[ "$arg" =~ ^[0-9]+$ ]] || [ "$arg" -eq 0 ]; then
      usage
    fi
    ;;
  send)
    if [ "$#" -ne 4 ]; then
      usage
    fi
    arg="$4"
    ;;
  *)
    usage
    ;;
esac

encoded=$(printf '%s' "$arg" | base64 | tr -d '\n')

ssh -o BatchMode=yes -o ConnectTimeout=15 "$host" bash -s -- "$op" "$handle" "$encoded" <<'EOF'
set -u
op="$1"
handle="$2"
arg=$(printf '%s' "$3" | base64 -d 2>/dev/null || printf '%s' "$3" | base64 -D)

while IFS= read -r sess; do
  [ -n "$sess" ] || continue
  meta=$(rex session inspect "$sess" --json 2>/dev/null </dev/null || true)
  printf '%s' "$meta" | grep -qF -- "${handle}\"" || continue
  block=""
  while IFS= read -r candidate; do
    [ -n "$candidate" ] || continue
    if rex capture -s "$sess" -b "$candidate" 2>/dev/null </dev/null | tail -n 12 | grep -qE 'auto mode on|esc to interrupt'; then
      block="$candidate"
      break
    fi
  done < <(printf '%s' "$meta" | grep -o 'block:[0-9a-f-]*' | awk '!seen[$0]++')
  if [ -z "$block" ]; then
    printf 'no agent block for %s\n' "$handle" >&2
    exit 1
  fi
  if [ "$op" = "send" ]; then
    rex send -s "$sess" -b "$block" "$arg" </dev/null || exit $?
    rex send -s "$sess" -b "$block" $'\r' </dev/null || exit $?
    printf 'sent to %s (%s)\n' "$handle" "$block"
    exit 0
  fi
  rex capture -s "$sess" -b "$block" 2>&1 </dev/null | grep -v '^[[:space:]]*$' | tail -n "$arg"
  exit 0
done < <(rex ls --json </dev/null | grep -o 'session:[0-9a-f-]*')

printf 'no session for %s\n' "$handle" >&2
exit 1
EOF
