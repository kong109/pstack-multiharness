This host experienced an outage or memory exhaustion that restarted the multiplexer service, ending your session and every background subagent and shell you started. Your session has been resumed with its conversation intact. Nobody is reading chat, so continue autonomously under the same brief.

In supervised mode first confirm the current decision owner with the controller. Reconcile outstanding HELD rulings and ACKs. Only the controller may retire and rebind a [host watchdog](../host-watchdog.md) after a replacement. Never assume a prior claim or grant transferred to a new session.

Do these steps now.

1. Assume every subagent and background shell you started before the outage is dead. Do not wait on them.
2. Restore the host's `PSTACK_RUNS_DIR`, the wave ID `WAVE`, and the tackle run ID `RUN` from your brief. Reconcile `/pstack-monitor --run <wave-id>`, `node "$T" status "$RUN"`, `git worktree list`, and open PRs on GitHub. Use the installed [tackle.mjs](../../tackle/scripts/tackle.mjs) for `T`. If an owner was partway through an issue, start a fresh owner in the existing worktree and tell it what is already committed and pushed. If you are a lander, check `node "$T" queue "$REPO"` and follow [tackle's claim procedure](../../tackle/SKILL.md#landing). Confirm the old session stopped before releasing its claim. Acquire your own claim before continuing.
3. Pass these standing host limits to every owner and verifier you start.
   - Run tests, probes, and fuzz binaries under a memory cap. On Linux or WSL, use `systemd-run --user --scope -q -p MemoryMax=6G -p MemorySwapMax=0 <command>`, or `ulimit -v 6291456` in the same shell if `systemd-run` is unavailable. On macOS, enforce an explicit size ceiling inside any test that exercises unbounded allocations.
   - Cap build parallelism (for example `cargo -j 4`) and run one build at a time per lane.
4. Use the [ledger.mjs](../../poteto-mode/scripts/ledger.mjs) path, handle, and host key from your brief. Run `node "$ledger" status "$handle" RESUMED "<UTC time>" --run "$WAVE" --agent "$handle" --host "$host"`.
5. Run `lane worktrees --prune --lanes` when your run finishes or stops early.
