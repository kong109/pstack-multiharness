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
    if ! [[ "$arg" =~ ^[0-9]+$ ]] || [ "$((10#$arg))" -eq 0 ]; then
      usage
    fi
    arg="$((10#$arg))"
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

resolved=$(python3 - "$handle" <<'PY'
import json
import re
import subprocess
import sys

handle = sys.argv[1]


def label_matches(label, target):
    if not isinstance(label, str):
        return False
    s = label.strip()
    while True:
        m = re.match(r"^(\S+)\s+(.+)$", s)
        if not m or re.search(r"[A-Za-z0-9]", m.group(1)):
            break
        s = m.group(2)
    return s == target or s == f"wr-{target}"


def collect_blocks(obj):
    out = []
    seen = set()

    def add(bid):
        if isinstance(bid, str) and bid and bid not in seen:
            seen.add(bid)
            out.append(bid)

    add(obj.get("focused_block_id"))

    layers = obj.get("layers")
    if isinstance(layers, list):
        for layer in layers:
            if not isinstance(layer, dict):
                continue
            add(layer.get("focused_block_id"))
            blocks = layer.get("blocks")
            if isinstance(blocks, list):
                for b in blocks:
                    add(b if isinstance(b, str) else (b.get("block_id") or b.get("id") if isinstance(b, dict) else None))

    blocks = obj.get("blocks")
    if isinstance(blocks, list):
        for b in blocks:
            add(b if isinstance(b, str) else (b.get("block_id") or b.get("id") if isinstance(b, dict) else None))

    block_ids = obj.get("block_ids")
    if isinstance(block_ids, list):
        for bid in block_ids:
            add(bid)

    return out


def collect_session_blocks(meta):
    windows = meta.get("windows")
    if not isinstance(windows, list) or not windows:
        return collect_blocks(meta)

    dict_windows = [w for w in windows if isinstance(w, dict)]
    focused_wid = meta.get("focused_window_id") or meta.get("active_window_id")
    if isinstance(focused_wid, str) and focused_wid:
        focused = [w for w in dict_windows if w.get("window_id") == focused_wid or w.get("id") == focused_wid]
        rest = [w for w in dict_windows if w.get("window_id") != focused_wid and w.get("id") != focused_wid]
        ordered_windows = focused + rest
    else:
        ordered_windows = dict_windows

    out = []
    seen = set()
    for w in ordered_windows:
        for bid in collect_blocks(w):
            if bid not in seen:
                seen.add(bid)
                out.append(bid)
    return out if out else collect_blocks(meta)


ls_proc = subprocess.run(["rex", "ls", "--json"], stdin=subprocess.DEVNULL, capture_output=True, text=True)
if ls_proc.returncode != 0:
    sys.stderr.write(f"no session for {handle}\n")
    sys.exit(1)

try:
    ls_data = json.loads(ls_proc.stdout or "null")
except json.JSONDecodeError:
    ls_data = None

raw_sessions = ls_data if isinstance(ls_data, list) else (ls_data.get("sessions", []) if isinstance(ls_data, dict) else [])
sessions = []
seen_sessions = set()
for item in raw_sessions:
    if isinstance(item, str):
        sid, ls_label = item, None
    elif isinstance(item, dict):
        sid = item.get("session_id") or item.get("id")
        ls_label = item.get("label") if item.get("label") is not None else item.get("name")
    else:
        continue
    if isinstance(sid, str) and sid and sid not in seen_sessions:
        seen_sessions.add(sid)
        sessions.append((sid, ls_label))

window_matches = []
session_matches = []
for sid, ls_label in sessions:
    ins_proc = subprocess.run(
        ["rex", "session", "inspect", sid, "--json"],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
    )
    if ins_proc.returncode != 0 or not ins_proc.stdout.strip():
        continue
    try:
        meta = json.loads(ins_proc.stdout)
    except json.JSONDecodeError:
        continue
    if not isinstance(meta, dict):
        continue

    windows = meta.get("windows")
    if isinstance(windows, list) and len(windows) > 0:
        for w in windows:
            if isinstance(w, dict) and (label_matches(w.get("label"), handle) or label_matches(w.get("name"), handle)):
                window_matches.append((sid, collect_blocks(w)))

    sess_labels = [meta.get("label"), meta.get("name")]
    if not any(isinstance(x, str) and x.strip() for x in sess_labels):
        sess_labels.append(ls_label)
    if any(label_matches(lbl, handle) for lbl in sess_labels):
        session_matches.append((sid, collect_session_blocks(meta)))

if len(window_matches) > 1:
    sys.stderr.write(f"ambiguous match for {handle}\n")
    sys.exit(1)
if len(window_matches) == 1:
    sess_id, candidate_blocks = window_matches[0]
elif len(session_matches) > 1:
    sys.stderr.write(f"ambiguous match for {handle}\n")
    sys.exit(1)
elif len(session_matches) == 1:
    sess_id, candidate_blocks = session_matches[0]
else:
    sys.stderr.write(f"no session for {handle}\n")
    sys.exit(1)

print(sess_id)
for bid in candidate_blocks:
    print(bid)
PY
) || exit $?

sess=""
block=""
while IFS= read -r line; do
  [ -n "$line" ] || continue
  if [ -z "$sess" ]; then
    sess="$line"
    continue
  fi
  if rex capture -s "$sess" -b "$line" 2>/dev/null </dev/null | tail -n 12 | grep -qE 'auto mode on|esc to interrupt'; then
    block="$line"
    break
  fi
done < <(printf '%s\n' "$resolved")

if [ -z "$block" ]; then
  printf 'no agent block for %s\n' "$handle" >&2
  exit 1
fi

if [ "$op" = "send" ]; then
  rex send -s "$sess" -b "$block" -- "$arg" </dev/null || exit $?
  rex send -s "$sess" -b "$block" -- $'\r' </dev/null || exit $?
  printf 'sent to %s (%s)\n' "$handle" "$block"
  exit 0
fi

rex capture -s "$sess" -b "$block" 2>&1 </dev/null | grep -v '^[[:space:]]*$' | tail -n "$arg"
exit 0
EOF
