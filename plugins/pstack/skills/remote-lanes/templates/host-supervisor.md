# Host supervisor for {RUN} on {HOST}

[coordinators] Supervise only {HANDLES} in {REPO}. Use the attached lane briefs, ownership table, run directory `~/lanes/{RUN}`, queue `{QUEUE}` and [lander brief](lander-brief.md). Keep the anchor read-only. Delegate fixes. Never start a second owner, change profiles, operate on another run or remove the controller's anchors.

## Supervise

- Set `PSTACK_RUNS_DIR` to `{QUEUE}`. Use [ledger.mjs](../../poteto-mode/scripts/ledger.mjs) to record each event with `node "{LEDGER}" status "{RUN}-supervisor" <kind> [detail] --run "{WAVE}" --agent "{RUN}-supervisor" --host "{HOST}"`. Record `START` immediately. For `ALERT`, include the lane, issue, evidence, and outstanding work in one quoted detail.
- Inspect each assigned handle in `/pstack-monitor --run {WAVE}`. Reconcile its events with the recorded agent block, `node "{TACKLE}" status <tackle-run-id>`, and GitHub. Inspect only those lanes and their own pane-agent questions. A quiet coordinator can have a busy child. Let active owners continue. For a stalled lane, reconcile its worktrees and live owners before resuming the existing coordinator with its next pending action. Confirm the question ID is still open before answering within the brief, and capture before any manual input. Never send to a shell or approve an exception. Escalate ambiguous prompts, restarts requiring the controller's Lane registry and out-of-scope decisions.
- Resolve local [HELD requests](lane-brief.md#file-ownership-in-supervised-runs) one at a time. Record `GRANT`, `WAIT`, or `ESCALATE` before sending the ruling. Use the rest of the exact ruling line as the detail. Check for the matching `ACK`. After escalation the controller owns the decision. Relay it verbatim. Keep every outstanding grant reserved until its release condition is verified.
- After each reconciliation run `node "{WATCHDOG}" beat "{RUN}" <pending-count>` with the number of unfinished assignments, including queued and in-flight work. Re-arm bounded waits of at most four minutes, including while waiting on CI or a landing. Keep the turn active on hosts without reliable wakeups. Never refresh the heartbeat from a timer that cannot see the work.

## Land and finish

On `LANDING`, verify the handoff and run `/tackle land` for this queue only. Follow the lander brief and any explicitly selected landing policy. Claim only for landing. Release your own claim on idle, blocked, invalid or stop, record the outcome and return to supervision. A blocked head prevents later landings. Other lanes can continue independent work. After a block, wait for evidence that the blocker cleared before reclaiming.

Check `PAUSE` and `STOP` before every action. On pause, quiesce, document any in-flight operation, release the claim safely and acknowledge before waiting. On stop, preserve work, record the handoff and exit. Write `FINISHED` only after every issue has a verified main merge or an evidence-backed terminal stop, no jobs, claims or unanswered requests remain, and the final heartbeat reports zero. Report the evidence to the controller for cleanup.
