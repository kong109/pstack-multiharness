# herdr driver verification results (unit 32)

Results from proving `lane --mux herdr` across the controller, the Linux host, the macOS host, and the Windows host against unit 32 checkouts (`herdr` `0.9.5` on the controller, the Linux host, and the macOS host; `herdr` `0.9.4-preview.2026-10-14-fbd2ae23927f` on the Windows host; all on protocol 22).

## Summary

- **Baselines:** Initial unit 32 baselines were generated with `bun tools/lane-parity.mjs --only lane --mux rex --write-baseline <file>` on the controller (local cases), the Linux host (local and `{host}` cases), and the macOS host (`{host}` cases). Per the plan, the Windows host compares against the Linux host Rex baseline (for `{host}` cases) and the controller Rex baseline (for local cases); the macOS host local run also compares against the controller Rex baseline (cross-host macOS baseline, since `rex` is not on `PATH` on the macOS host). After [#313](https://github.com/kong109/pstack-multiharness/issues/313), [#324](https://github.com/kong109/pstack-multiharness/issues/324), [#325](https://github.com/kong109/pstack-multiharness/issues/325), and [#345](https://github.com/kong109/pstack-multiharness/issues/345) landed on `main`, the [#331](https://github.com/kong109/pstack-multiharness/issues/331) rerun generated fresh Rex baselines (`--prefix 331 --only lane --mux rex --write-baseline <file>`) for the affected subsets (3 local cases on the controller, 10 remote `{host}` cases against the Linux host) and re-verified only the affected cases on the Linux host and the Windows host. For [#368](https://github.com/kong109/pstack-multiharness/issues/368), after restarting the macOS host `herdr` server from inside the desktop session, the rerun generated a fresh macOS host Rex baseline (`--prefix 368m --only lane --mux rex --host <macos-host> --write-baseline <file>`) and re-verified the 19 pre-[#373](https://github.com/kong109/pstack-multiharness/issues/373) remote `{host}` cases on the macOS host (`1` `expected-difference` on `add-remote-basic`, `12` live-command `same` including `remote-gc-applied-host`, `6` pre-[#373](https://github.com/kong109/pstack-multiharness/issues/373) cases that stopped at refused `--headless --remote` setup, and `0` `differs`). In [#368](https://github.com/kong109/pstack-multiharness/issues/368) Part 2, after normalizing Windows symlink target separators in `tools/lane-parity/normalize.mjs`, `sync-files-all-headless-worktree` was re-verified on the Windows host against a fresh controller Rex baseline (`--prefix 368s`) and returned `same`. Those 6 remote cases and `add-refuse-headless-remote` were superseded in [#373](https://github.com/kong109/pstack-multiharness/issues/373), where all 7 ran against live remote lanes and returned `same` on the Linux host and the macOS host (and `add-refuse-headless-remote` returned `same` on the Windows host). In [#395](https://github.com/kong109/pstack-multiharness/issues/395), the new `rebase-remote-pushed` case was verified with `--mux herdr` against the Linux host Rex baseline across the Linux host, the macOS host, and the Windows host (`--tool-timeout-ms 180000`), returning `same` on all three hosts.
- **Driver fixes landed in `plugins/pstack/skills/lane/scripts/lib/drivers/herdr.mjs`:**
  1. Added `resolveHerdrSpawnEnv` in `createDefaultTransport`: `herdr --machine <host>` loads its saved SSH machine registry from `$XDG_STATE_HOME/herdr/client/endpoints.json` (falling back to `%LOCALAPPDATA%\herdr\client\endpoints.json`, `%USERPROFILE%\AppData\Local\herdr\client\endpoints.json`, or `$HOME/.local/state/herdr/client/endpoints.json` when `XDG_STATE_HOME` is unset). Whenever a caller sets `XDG_STATE_HOME` (including empty `""`) without provisioning `herdr/client/endpoints.json` there and a default registry exists (on POSIX or Windows), the driver omits all case variants of `XDG_STATE_HOME` for `--machine` calls so remote lookups resolve against the default registry.
  2. Cut remote `exec()` SSH round trips by 2 per call after warmup (10 -> 8 on the Linux host, 7 -> 5 on the Windows host) by caching the host's exec workspace ID per driver instance (with stale-workspace snapshot retry) and reusing non-truncated `pane wait-output` read text (falling back once to `pane read` on truncated or corrupt payloads) while keeping `waitForPaneShell` readiness checks for every new disposable pane.
- **Tracked defects in other units:** None. (All defects targeted by the [#331](https://github.com/kong109/pstack-multiharness/issues/331) rerun — [#313](https://github.com/kong109/pstack-multiharness/issues/313), [#324](https://github.com/kong109/pstack-multiharness/issues/324), [#325](https://github.com/kong109/pstack-multiharness/issues/325), and [#345](https://github.com/kong109/pstack-multiharness/issues/345) — landed on `main` and verified in rerun; earlier unit 32 pre-merge fixes [#294](https://github.com/kong109/pstack-multiharness/issues/294), [#295](https://github.com/kong109/pstack-multiharness/issues/295), [#298](https://github.com/kong109/pstack-multiharness/issues/298), and [#299](https://github.com/kong109/pstack-multiharness/issues/299) were already merged before the initial unit 32 run.)
- **Documented Windows differences (no open issue):**
  - `rename-with-live-session`: on Windows, `lane rename` refuses up front with exit `1` when a live session holds the worktree open and names `lane close <name>` (for live extra windows, it directs running `lane close` inside each extra window), leaving the worktree, branch, and session unchanged (Windows locks a directory that is a live process's working directory).
- **Host environment notes:**
  - **the macOS host:** The `herdr` server must be started from inside the macOS desktop session so `gh` and HTTPS `git clone` can read the macOS Keychain (see `docs/lanes/drivers/herdr.md`). With the server running inside the desktop session, remote `{host}` parity passed all 21 cases (`1` `expected-difference` on `add-remote-basic`, `20` `same` including `remote-gc-applied-host` which ran only through `lane` against the Rex `lane` baseline and never `workrex`, all 7 cases freshly verified in [#373](https://github.com/kong109/pstack-multiharness/issues/373), and `rebase-remote-pushed` verified in [#395](https://github.com/kong109/pstack-multiharness/issues/395), `0` `differs`). Local parity counts (`124` `same`, `4` display-only `differs`, `1` `lane only`, matching the controller and the Linux host) are carried forward from the earlier unit 32 run (`--host` skips local cases).
  - **the Windows host:** `herdr` `0.9.4-preview` on Windows ConPTY does not report child foreground processes in `pane process-info` (always lists `pwsh.exe`), so `status()` returns `null` for unreported non-shell commands run inside `pwsh.exe` (5 conformance cases). Three additional conformance cases timed out on PowerShell prompt startup / multi-open SSH latency. Local parity recorded `124` `same`, `4` `differs` (3 display-only, 1 documented Windows difference), `1` `lane only`. Remote `{host}` parity passed all 10 rerun cases (`1` `expected-difference`, `9` `same`) using `--tool-timeout-ms 300000` (and `--tool-timeout-ms 600000` for `remove-remote-lane` and `remove-remote-keep-branch` due to Windows SSH round-trip latency).
- **Cleanup verification:** Verified zero leftover `395-*`, `368m*`, `probe-368m*`, `lane-conf-*`, or `lane-exec-*` workspaces or tabs on the controller and the remote hosts (`herdr api snapshot`), zero temporary directories, zero leftover worktrees, and zero `395-*` or `368m*` branches on the scratch repository.

## Conformance suite

Run with `conformance()` from `plugins/pstack/skills/lane/scripts/lib/drivers/contract.mjs` (controller via `bun test tests/lane-driver-herdr.test.mjs`; remote hosts from the controller via `herdr --machine <host>`):

| Suite | the controller | the Linux host | the macOS host | the Windows host |
| --- | --- | --- | --- | --- |
| Unit + fake-transport + helper tests | 47 pass, 0 fail (plus 2 real-herdr tests below = 49 total in `tests/lane-driver-herdr.test.mjs`) | — | — | — |
| Real-herdr `conformance()` | 23/23 pass, 0 fail, 0 skipped | 23/23 pass, 0 fail, 0 skipped | 23/23 pass, 0 fail, 0 skipped | 15/23 pass, 8 fail (5 ConPTY `pane process-info` shell-only foreground limitation; 3 PowerShell startup / multi-open SSH latency timeouts) |

## Extra commands (isolated `XDG_CONFIG_HOME` and `XDG_STATE_HOME`)

Run from this unit checkout on each host in a fresh temporary git repository (`worktrees --prune --lanes` ran only in that temporary repository; `remote login`, `remote setup`, and applied `remote gc` were never run against any host):

| Command | the controller | the Linux host | the macOS host | the Windows host |
| --- | --- | --- | --- | --- |
| `lane config path` | exit 0 | exit 0 | exit 0 | exit 0 |
| `lane config reference` | exit 0 | exit 0 | exit 0 | exit 0 |
| `lane completions bash` / `zsh` / `fish` / `powershell` / `elvish` | exit 0 (5/5) | exit 0 (5/5) | exit 0 (5/5) | exit 0 (5/5) |
| `lane remote` / `remote list` / `remote list --json` | exit 0 (3/3) | exit 0 (3/3) | exit 0 (3/3) | exit 0 (3/3) |
| `lane worktrees` | exit 0 | exit 0 | exit 0 | exit 0 |
| `lane add --headless --mux herdr` + `worktrees --keep` / `--no-keep` / `--prune --lanes` | exit 0 | exit 0 | exit 0 | exit 0 |
| `lane migrate --dry-run` | exit 0 | exit 0 | exit 0 | exit 0 |

## Local parity cases (129 cases)

Run locally on each of the four machines via `bun tools/lane-parity.mjs --mux herdr --baseline <rex-baseline>`:

| Case | the controller | the Linux host | the macOS host | the Windows host |
| --- | --- | --- | --- | --- |
| `add-headless-basic` | same | same | same | same |
| `add-headless-json` | same | same | same | same |
| `add-local-basic` | same | same | same | same |
| `add-local-base-name-background-no-hooks-no-file-ops` | same | same | same | same |
| `add-local-prompt-inline` | same | same | same | same |
| `add-local-prompt-file-only` | same | same | same | same |
| `add-local-dry-run` | same | same | same | same |
| `add-local-count` | same | same | same | same |
| `add-local-foreach` | same | same | same | same |
| `add-local-open-if-exists` | same | same | same | same |
| `add-local-with-changes` | same | same | same | same |
| `add-refuse-fork-empty-store` | same | same | same | same |
| `add-refuse-headless-disallowed-flag` | same | same | same | same |
| `add-refuse-count-with-foreach` | same | same | same | same |
| `add-local-one-count-with-name` | same | same | same | same |
| `add-local-parent-session` | same | same | same | same |
| `add-refuse-headless-with-agent` | same | same | same | same |
| `add-refuse-count-with-multiple-agents` | same | same | same | same |
| `add-refuse-pr-with-base` | same | same | same | same |
| `capture-unknown-target` | same | same | same | same |
| `capture-lines-short-unknown-target` | same | same | same | same |
| `capture-lines-long-unknown-target` | same | same | same | same |
| `capture-missing-name` | same | same | same | same |
| `close-nonexistent-exit` | same | same | same | same |
| `close-main-worktree-refused` | same | same | same | same |
| `close-headless-refused` | same | same | same | same |
| `close-open-window` | same | same | same | same |
| `close-already-closed-refused` | same | same | same | same |
| `completions-bash` | same | same | same | same |
| `completions-zsh` | same | same | same | same |
| `completions-fish` | same | same | same | same |
| `completions-powershell` | same | same | same | same |
| `completions-elvish` | same | same | same | same |
| `config-path-exit` | same | same | same | same |
| `config-path-stdout` | same | same | same | same |
| `config-reference-exit` | same | same | same | same |
| `config-reference-stdout` | same | same | same | same |
| `init-creates-starter-config` | same | same | same | same |
| `init-refuses-existing-config` | same | same | same | same |
| `list-main-only-text` | same | same | same | same |
| `list-main-only-json` | same | same | same | same |
| `list-main-only-ls-alias` | same | same | same | same |
| `list-main-only-no-match` | same | same | same | same |
| `list-main-only-no-match-json` | same | same | same | same |
| `list-basic-text` | differs (`stdout`: table column width varies with run prefix length and `rex` vs `herdr` MUX label) | differs (`stdout`: table column width varies with run prefix length and `rex` vs `herdr` MUX label) | differs (`stdout`: table column width varies with run prefix length and `rex` vs `herdr` MUX label) | differs (`stdout`: table column width varies with run prefix length and `rex` vs `herdr` MUX label) |
| `list-json` | same | same | same | same |
| `list-ls-alias` | differs (`stdout`: table column width varies with run prefix length and `rex` vs `herdr` MUX label) | differs (`stdout`: table column width varies with run prefix length and `rex` vs `herdr` MUX label) | differs (`stdout`: table column width varies with run prefix length and `rex` vs `herdr` MUX label) | differs (`stdout`: table column width varies with run prefix length and `rex` vs `herdr` MUX label) |
| `list-filter-handle` | same | same | same | same |
| `list-filter-branch` | same | same | same | same |
| `list-filter-no-match` | same | same | same | same |
| `list-filter-no-match-json` | same | same | same | same |
| `merge-basic` | same | same | same | same |
| `merge-keep` | same | same | same | same |
| `merge-rebase` | same | same | same | same |
| `merge-into-branch` | same | same | same | same |
| `merge-conflict` | same | same | same | same |
| `merge-nonexistent` | same | same | same | same |
| `merge-keep-cleanup-conflict` | same | same | same | same |
| `open-missing-name-refused` | same | same | same | same |
| `open-mode-session-conflict` | same | same | same | same |
| `open-not-found-exits-1` | same | same | same | same |
| `open-new-session-mode-refused` | same | same | same | same |
| `open-headless-worktree` | differs (`stdout`: `Opened herdr session` vs `Opened Rex session`) | differs (`stdout`: `Opened herdr session` vs `Opened Rex session`) | differs (`stdout`: `Opened herdr session` vs `Opened Rex session`) | differs (`stdout`: `Opened herdr session` vs `Opened Rex session`) |
| `path-by-handle` | same | same | same | same |
| `path-by-branch-when-handle-differs` | same | same | same | same |
| `path-handle-before-branch` | same | same | same | same |
| `path-main-worktree` | same | same | same | same |
| `path-missing-worktree` | same | same | same | same |
| `path-missing-arg` | same | same | same | same |
| `reap-agents-empty-default` | same | same | same | same |
| `reap-agents-empty-hours` | same | same | same | same |
| `reap-agents-force-lane-only` | lane only | lane only | lane only | lane only |
| `rebase-clean-onto-updated-main` | same | same | same | same |
| `rebase-self-on-main-refused` | same | same | same | same |
| `rebase-nonexistent-worktree` | same | same | same | same |
| `rebase-conflict-exits-nonzero` | same | same | same | same |
| `remote-bare-exit` | same | same | same | same |
| `remote-list-exit` | same | same | same | same |
| `remote-list-json` | same | same | same | same |
| `remote-logs-empty` | same | same | same | same |
| `remove-nonexistent-exit` | same | same | same | same |
| `remove-all-empty` | same | same | same | same |
| `remove-gone-empty` | same | same | same | same |
| `remove-conflict-all-gone` | same | same | same | same |
| `remove-alias-rm-nonexistent` | same | same | same | same |
| `remove-clean-headless` | same | same | same | same |
| `remove-keep-branch` | same | same | same | same |
| `remove-all-force` | same | same | same | same |
| `remove-clean-windowed` | same | same | same | same |
| `rename-worktree-keeps-branch` | same | same | same | same |
| `rename-with-branch-flag` | same | same | same | same |
| `rename-with-short-b-flag` | same | same | same | same |
| `rename-same-handle-with-branch-flag` | same | same | same | same |
| `rename-with-live-session` | differs (`stdout`: `Renamed 1 herdr target` vs `Renamed 1 Rex target`) | differs (`stdout`: `Renamed 1 herdr target` vs `Renamed 1 Rex target`) | differs (`stdout`: `Renamed 1 herdr target` vs `Renamed 1 Rex target`) | differs (documented Windows difference: `lane rename` refuses up front with exit `1` while a live session holds the worktree open and names `lane close <name>`) |
| `rename-refuses-same-handle-without-branch` | same | same | same | same |
| `rename-refuses-main-worktree` | same | same | same | same |
| `rename-refuses-not-found` | same | same | same | same |
| `rename-refuses-handle-collision` | same | same | same | same |
| `rename-refuses-branch-collision` | same | same | same | same |
| `rename-refuses-missing-args` | same | same | same | same |
| `resurrect-empty-repo` | same | same | same | same |
| `resurrect-dry-run-empty-repo` | same | same | same | same |
| `resurrect-dry-run-with-headless-worktree` | same | same | same | same |
| `resurrect-with-headless-worktree` | same | same | same | same |
| `run-missing-lane` | same | same | same | same |
| `run-headless-no-agent` | same | same | same | same |
| `send-missing-lane` | same | same | same | same |
| `send-headless-no-agent` | same | same | same | same |
| `send-until-without-wait` | same | same | same | same |
| `send-timeout-without-wait` | same | same | same | same |
| `send-text-and-file-conflict` | same | same | same | same |
| `shell-missing-name` | same | same | same | same |
| `shell-unknown-name` | same | same | same | same |
| `shell-host-flag-unknown-name` | same | same | same | same |
| `shell-refuses-local-lane` | same | same | same | same |
| `status empty repository prints no active agents` | same | same | same | same |
| `status json empty repository` | same | same | same | same |
| `status all empty repository` | same | same | same | same |
| `status git empty repository` | same | same | same | same |
| `status unknown target exits 1` | same | same | same | same |
| `status unknown target json exits 1` | same | same | same | same |
| `status all with positional target exits 2` | same | same | same | same |
| `sync-files-main-worktree-refused` | same | same | same | same |
| `sync-files-all-no-worktrees` | same | same | same | same |
| `sync-files-all-headless-worktree` | same | same | same | same |
| `wait-unknown-target` | same | same | same | same |
| `wait-timeout-local` | same | same | same | same |
| `wait-any-timeout-local` | same | same | same | same |
| `wait-status-working-timeout-local` | same | same | same | same |

## Remote `{host}` parity cases (21 cases)

Run from the controller via `bun tools/lane-parity.mjs --host <host> --mux herdr --baseline <rex-baseline>` (the controller has no remote `{host}` column of its own). In [#373](https://github.com/kong109/pstack-multiharness/issues/373), the six fixed remote cases (`merge-remote-basic`, `path-remote-refusal`, `rebase-remote-host`, `rename-remote-refusal`, `run-refuses-remote-lane`, `send-remote-live-agent`) and `add-refuse-headless-remote` were freshly rerun against a fresh Linux Rex `lane` baseline on the Linux host and the macOS host (`7/7` `same` on both; `merge-remote-basic` used `--tool-timeout-ms 300000`), and `add-refuse-headless-remote` returned `same` on the Windows host. In [#395](https://github.com/kong109/pstack-multiharness/issues/395), the new `rebase-remote-pushed` case was verified against the Linux host Rex baseline across the Linux host, the macOS host, and the Windows host (`--tool-timeout-ms 180000`), returning `same` on all three hosts:

| Case | the controller | the Linux host | the macOS host | the Windows host |
| --- | --- | --- | --- | --- |
| `add-remote-basic` | not possible (controller is the local host) | expected-difference (`session`: lane-to-lane comparison against the Rex baseline; `herdr` session collector omits `firstWindowLabel` present in the Rex session collector, matching the case's `expectedDifference` on `session`) | expected-difference (`session`: in this lane-to-lane comparison against the Rex baseline, the `herdr` session collector omits `firstWindowLabel` present in the Rex session collector; `compareFacts` emits `expected-difference` because the case marks `session` as an expected difference for Workrex vs `lane` naming) | expected-difference (`session`: lane-to-lane comparison against the Rex baseline; `herdr` session collector omits `firstWindowLabel` present in the Rex session collector, matching the case's `expectedDifference` on `session`) |
| `add-refuse-headless-remote` | not possible (controller is the local host) | same | same | same |
| `close-remote-refused` | not possible (controller is the local host) | same | same | same |
| `list-remote-host` | not possible (controller is the local host) | same | same | same |
| `merge-remote-basic` | not possible (controller is the local host) | same (with `--tool-timeout-ms 300000`) | same | not rerun after [#373](https://github.com/kong109/pstack-multiharness/issues/373) |
| `open-remote-new-refused` | not possible (controller is the local host) | same | same | same |
| `path-remote-refusal` | not possible (controller is the local host) | same | same | not rerun after [#373](https://github.com/kong109/pstack-multiharness/issues/373) |
| `rebase-remote-host` | not possible (controller is the local host) | same | same | not rerun after [#373](https://github.com/kong109/pstack-multiharness/issues/373) |
| `rebase-remote-pushed` | not possible (controller is the local host) | same | same | same (with `--tool-timeout-ms 180000`) |
| `remote-doctor-host` | not possible (controller is the local host) | same | same | same |
| `remote-gc-dry-run-host` | not possible (controller is the local host) | same | same | same |
| `remote-gc-applied-host` | not possible (controller is the local host) | not possible (applied remote gc is forbidden by parity safety rules; dry-run only) | same (ran only through `lane` against the Rex `lane` baseline, never `workrex`, per parity safety rules) | not possible (applied remote gc is forbidden by parity safety rules; dry-run only) |
| `remove-remote-lane` | not possible (controller is the local host) | same | same | same |
| `remove-remote-keep-branch` | not possible (controller is the local host) | same | same | same |
| `rename-remote-refusal` | not possible (controller is the local host) | same | same | not rerun after [#373](https://github.com/kong109/pstack-multiharness/issues/373) |
| `run-refuses-remote-lane` | not possible (controller is the local host) | same | same | not rerun after [#373](https://github.com/kong109/pstack-multiharness/issues/373) |
| `send-remote-live-agent` | not possible (controller is the local host) | same | same | not rerun after [#373](https://github.com/kong109/pstack-multiharness/issues/373) |
| `shell-remote-lane` | not possible (controller is the local host) | same | same | same |
| `shell-remote-lane-host-flag` | not possible (controller is the local host) | same | same | same |
| `status remote lane on host` | not possible (controller is the local host) | same | same | same |
| `wait-remote-timeout` | not possible (controller is the local host) | same | same | same |
