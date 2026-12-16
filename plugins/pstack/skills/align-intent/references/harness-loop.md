# Live interview loop

Run one persistent server and one one-shot waiter at a time. Process each event as soon as it arrives. Never wait for a whole round or ask the user to ping you to collect answers.

## Start the server

Set `SKILL_DIR` to the absolute path of the installed directory containing this skill's `SKILL.md`. Keep the actual paths across shell calls. For a new interview, create a private directory outside the checkout.

```sh
SESSION_DIR=$(mktemp -d "${TMPDIR:-/tmp}/align-intent.XXXXXXXX")
SERVER="$SKILL_DIR/scripts/grill-server.mjs"
WAITER="$SKILL_DIR/scripts/wait-answer.mjs"
```

Write the initial [state](state-schema.md) with `lastProcessedSeq: 0`. For a resumed interview, reuse its directory, state and cursor. Start the server as a managed daemon or run the following in a POSIX shell.

```sh
nohup node "$SERVER" --dir "$SESSION_DIR" >"$SESSION_DIR/server.log" 2>&1 </dev/null &
echo $! > "$SESSION_DIR/server.pid"
```

Wait for the server's ready message and read its current `port.txt`. Keep the server bound to loopback.

```sh
URL="http://127.0.0.1:$(cat "$SESSION_DIR/port.txt")"
open "$URL" 2>/dev/null || xdg-open "$URL" 2>/dev/null || true
printf '%s/\n' "$URL"
```

Share the URL in a progress update. Start the first wait immediately. If a user submitted before the waiter started, it will read the existing inbox first.

## Choose the wait mode

### Codex and any runtime without automatic wakeups

**Stay in the current turn.** Use this mode for Codex, OpenCode, Pi, OMP, generic shells and any uncertain runtime. A command that continues after a tool call yields is insufficient evidence that it can resume a finished turn.

```sh
AFTER=$(node -p 'require(process.argv[1]).lastProcessedSeq ?? 0' "$SESSION_DIR/state.json")
node "$WAITER" --dir "$SESSION_DIR" --after "$AFTER" --timeout 30
```

- If Codex returns a running command ID, use `write_stdin` with empty input on that same session until it exits. Keep the turn active through tool yields. Never leave a second waiter competing with the first.
- Exit **0** means process the returned events immediately. Follow [Apply one event](#apply-one-event), then run the wait command again with the updated cursor.
- Exit **124** means the wait expired. Check for chat confirmation or cancellation and immediately renew the blocking wait at the same cursor. A short tool limit calls for shorter waits, even repeated one-second waits. A timeout never means completion.
- If interrupted or the tool reports an error, check whether the waiter is still running. Recover its output or restart from the saved cursor. The inbox retains arrivals between waits. Never poll the file with a sleep loop.

### Claude Code and Antigravity with verified wakeups

Only use background waiting when completion actually schedules a new agent turn in this session. Claude Code can use `Bash` with `run_in_background: true`. Antigravity can use `run_command` with `IsDaemon: true` for the server and `IsDaemon: false` for the waiter. Otherwise use the blocking mode above.

Run the same waiter command without `--timeout`. If it returns immediately, process the events now. Only yield the turn after confirming the waiter is running and completion will resume you. On wake, collect its JSON, process events and re-arm before yielding again. If a wakeup fails, resume from the saved cursor and switch to blocking waits.

## Apply one event

The waiter prints `{lastSeq, received}`. Read every event in sequence order. Before each, fetch `GET /api/state` or read the latest `state.json`. Start with the first event after `lastProcessedSeq`. Write **one** response to `$SESSION_DIR/edit.json`. Choose the matching shape below and replace the example content.

For a Submit, explain the decision and any immediate effects.

```json
{"seq":1,"questionId":"Q1","agentResolution":"Keep the filter when paging through search results."}
```

For a Clarify, respond to the actual comment. Include all changed fields inside `revision`. Preserve option IDs when their meanings stay the same. Give changed choices new IDs so an old draft cannot silently select a different meaning.

```json
{"seq":2,"questionId":"Q2","revision":{"plain":"This choice applies to the current workspace only.","revisionNote":"I clarified which workspace this setting affects."}}
```

Include `followUps` as an array of [complete question objects](state-schema.md#question-object-questions) in the same edit whenever an event unlocks questions. The server assigns their parent, round and open status. Use optional `agentMessage` for a short update and `glossary` for the updated glossary array. For a card already superseded by a later submission, send only its older `seq` and `questionId`. Read both comments when resolving the newer event.

```sh
curl --silent --show-error --fail-with-body \
  -H 'Content-Type: application/json' -H 'X-Align-Intent: agent' \
  --data-binary "@$SESSION_DIR/edit.json" "$URL/api/process"
```

The server serializes this edit with browser submissions. On success, look for `ok: true` and `lastProcessedSeq`. A superseded event advances the cursor without changing the newer card. On rejection or lost output, reload the saved cursor and retry only missing work. Never advance to the waiter's `lastSeq` until every event through that value has been processed. Never overwrite the live state file or truncate the inbox.

Publish each edit before working on the next one. After draining the result, re-arm after the highest processed sequence, even if all visible cards look settled. The next waiter immediately returns anything that arrived during processing.

## Final chat sign-off and cleanup

`awaiting-confirmation` means the cards are settled and the current inbox is drained. Summarize the settled choices and ask for explicit chat confirmation once for that revision. In Codex, use a nonterminal user-input tool and continue renewing the blocking waiter. A chat confirmation request is separate from collecting browser answers.

Before closing, check the current state and inbox again. A newer event takes priority over confirmation of an earlier version. Process revisions and request fresh confirmation once settled. On explicit confirmation of the current decisions or cancellation, stop any active waiter and the server using the recorded task handles (`TaskStop`, `manage_task`, or the recorded process IDs). For a detached server you started, use `kill "$(cat "$SESSION_DIR/server.pid")"`. Keep the session files. Only confirmed decisions proceed to the documentation step.
