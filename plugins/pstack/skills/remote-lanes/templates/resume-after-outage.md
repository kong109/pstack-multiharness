This host experienced an outage or memory exhaustion that restarted the multiplexer service, ending your session and every background subagent and shell you started. Your session has been resumed with its conversation intact. Nobody is reading chat, so continue autonomously under the same brief.

In supervised mode first confirm the current decision owner with the controller. Reconcile outstanding HELD rulings and ACKs. Only the controller may retire and rebind a [host watchdog](../host-watchdog.md) after a replacement. Never assume a prior claim or grant transferred to a new session.

Do these steps now.

1. Assume every subagent and background shell you started before the outage is dead. Do not wait on them.
2. Re-read your run state from disk (`run.json` in your run directory, tackle status, `git worktree list`, and open PRs on GitHub) and continue from where the state leaves off. If an owner was partway through an issue, start a fresh owner for that issue in the existing worktree and tell it what is already committed and pushed. If you are a lander, check `lander.lock` and continue if the claim is yours.
3. Pass these standing host limits to every owner and verifier you start.
   - Run tests, probes, and fuzz binaries under a memory cap. On Linux or WSL, use `systemd-run --user --scope -q -p MemoryMax=6G -p MemorySwapMax=0 <command>`, or `ulimit -v 6291456` in the same shell if `systemd-run` is unavailable. On macOS, enforce an explicit size ceiling inside any test that exercises unbounded allocations.
   - Cap build parallelism (for example `cargo -j 4`) and run one build at a time per lane.
4. Append `RESUMED <utc time>` to your status file.
5. Run `lane worktrees --prune --lanes` when your run finishes or stops early.
