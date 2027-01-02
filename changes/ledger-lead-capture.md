Tackle runs now record their lead. `tackle init` stores the lead's harness and session, and each `review` and `update` collects the lead's usage, including its native subagents, and syncs the linked PRs from GitHub. `--final-json` closes the run. Before this, `/pstack-monitor` showed no lead usage, no native subagents, and no merged PRs for a tackle run, and the run stayed active forever. Codex agents that run one after another in the same checkout are now told apart by when their sessions started, where the second agent's usage used to be dropped.

The `/pstack-monitor` replay now shows each tackle issue in the In work column from the previous merge until its PR opens. Usage and PR results collected after a run replay at the time they happened instead of at the time they were collected, and playback stops at the last recorded event instead of running through idle time.

Opening the run that launched a set of lanes in `/pstack-monitor` now shows every lane's tackle run together, including lanes on other hosts. Each lane's tackle run has its own run ID, so the monitor showed one lane at a time and nothing from remote hosts. `ledger.mjs pull --lanes` copies the remote runs and refreshes PR results, and the monitor runs it every two minutes while a page shows an active run, unless you pass `--no-refresh`.

Point at a dot on the `/pstack-monitor` map to see its lane, issue, PR, state and writer. The green ring around a PR in the gate now grows over that push's whole gate run. It used to look full after about a minute, because it was paced by the shortest checks. A red ring now clears once a later push passes.

Pane, lane and T3 agents now join the tackle run of the Claude session that launched them. An agent launched from a worktree that held another session's run used to be recorded under that other run. A tackle run that started without knowing its lead learns it at the lead's next `review` or `update`.

A tackle run now ends when its landing PR merges, even if someone merges it without the lander. Before, the run stayed active and its timeline kept growing.
