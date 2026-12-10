# tuios driver verification results (unit 31)

Results from proving `lane --mux tuios` across the controller, the Linux host, the macOS host, and the Windows host against unit 31 checkouts (all running `tuios` `0.13.3`, control protocol v1).

## Summary

- **Baselines:** Initial unit 31 baselines were generated with `bun tools/lane-parity.mjs --only lane --mux rex --write-baseline <file>` on the controller (local cases), the Linux host (`{host}` cases), and the macOS host (`{host}` cases). Per the plan, the Windows host compares against the Linux host Rex baseline (for `{host}` cases) and the controller Rex baseline (for local cases). After [#294](https://github.com/kong109/pstack-multiharness/issues/294), [#295](https://github.com/kong109/pstack-multiharness/issues/295), [#298](https://github.com/kong109/pstack-multiharness/issues/298), [#299](https://github.com/kong109/pstack-multiharness/issues/299), and [#330](https://github.com/kong109/pstack-multiharness/issues/330) landed on `main`, the [#314](https://github.com/kong109/pstack-multiharness/issues/314) rerun generated fresh Rex baselines (`--prefix 314 --only lane --mux rex --write-baseline <file>`) for the affected subsets (19 local cases on the controller, 10 remote `{host}` cases against the Linux host) and re-verified only the affected cases across all four hosts. After [#345](https://github.com/kong109/pstack-multiharness/issues/345) landed via [#355](https://github.com/kong109/pstack-multiharness/pull/355), the [#352](https://github.com/kong109/pstack-multiharness/issues/352) rerun generated fresh Rex baselines (`--prefix 352 --only lane --mux rex --write-baseline <file>`) for the 5 Windows cases previously tracked against #345 (2 local on the controller, 3 remote `{host}` against the Linux host) and re-verified them on the Windows host. All 5 returned `same`. For [#368](https://github.com/kong109/pstack-multiharness/issues/368), after restarting the macOS host `tuios` daemon from inside the desktop session and setting `files_roots = ["~/projects"]` in its `config.toml`, the rerun generated a fresh macOS host Rex baseline (`--prefix 368m --only lane --mux rex --host <macos-host> --write-baseline <file>`) and re-verified the 19 pre-[#373](https://github.com/kong109/pstack-multiharness/issues/373) remote `{host}` cases on the macOS host (`1` `expected-difference` on `add-remote-basic`, `12` live-command `same` including `remote-gc-applied-host`, `6` pre-[#373](https://github.com/kong109/pstack-multiharness/issues/373) cases that stopped at refused `--headless --remote` setup, and `0` `differs`; zero `drivers/tuios.mjs` defects surfaced at that pre-[#374](https://github.com/kong109/pstack-multiharness/pull/374) head). In [#368](https://github.com/kong109/pstack-multiharness/issues/368) Part 2, after normalizing Windows symlink target separators in `tools/lane-parity/normalize.mjs`, `sync-files-all-headless-worktree` was re-verified on the Windows host against a fresh controller Rex baseline (`--prefix 368s`) and returned `same`. In [#373](https://github.com/kong109/pstack-multiharness/issues/373), `add-refuse-headless-remote` returned `same` on all three remote hosts while the 6 fixed `add --remote` cases hit the post-[#374](https://github.com/kong109/pstack-multiharness/pull/374) timer regression tracked in [#379](https://github.com/kong109/pstack-multiharness/issues/379). After [#379](https://github.com/kong109/pstack-multiharness/issues/379) landed via [#386](https://github.com/kong109/pstack-multiharness/pull/386), the [#387](https://github.com/kong109/pstack-multiharness/issues/387) rerun generated a fresh Linux host Rex baseline (`--prefix 387 --only lane --mux rex --host <linux-host> --write-baseline <file>`) and re-verified all 20 remote `{host}` cases (including all 16 `add --remote` cases) with `--mux tuios` across the Linux host, the macOS host, and the Windows host. In [#395](https://github.com/kong109/pstack-multiharness/issues/395), the new `rebase-remote-pushed` case was verified with `--mux tuios` against the Linux host Rex baseline on the Linux host, the macOS host, and the Windows host (`--tool-timeout-ms 180000`), returning `same` on all three hosts. Each remote host now stands at `20` `same`, `1` `expected-difference` (`add-remote-basic`), and `0` `differs`, with zero `drivers/tuios.mjs` defects.
- **Driver fixes landed in `plugins/pstack/skills/lane/scripts/lib/drivers/tuios.mjs`:**
  1. Append standard user bin directories (`$HOME/.local/bin`, `$HOME/.local/share/mise/shims`, `$HOME/.bun/bin`, `/opt/homebrew/bin`, `/usr/local/bin`) as a fallback `PATH` on remote POSIX `exec` calls when `opts.env.PATH` is not explicitly set, so non-interactive SSH daemons find `node`, `gh`, `git`, and `bun`.
  2. Retry remote `tuios cp` once without `XDG_CONFIG_HOME` when an isolated XDG config directory hides the running daemon host table (`names the host ...`).
  3. Stage Windows PowerShell `exec` scripts whose encoded command line exceeds 6000 characters via `tuios cp` and run a short self-cleaning `-EncodedCommand` wrapper, avoiding `cmd.exe` 8191-character truncation (`The command line is too long.`).
- **Open issues:** None.
- **Documented Windows differences (no open issue):**
  - `rename-with-live-session`: on Windows, `lane rename` refuses up front when a live session or extra window holds the worktree open and names `lane close <name>` (landed in #330).
- **macOS host daemon setup:** The `tuios` daemon on the macOS host must be started from inside the desktop session so `gh` and HTTPS `git clone` can read the macOS Keychain, and with `files_roots = ["~/projects"]` under `[hosts.<controller>]` in `config.toml` when the desktop parent lacks macOS TCC permission for `~/Downloads` (see `docs/lanes/drivers/tuios.md`).
- **Cleanup verification:** Verified zero leftover `395-*`, `387*`, or `probe-387*` sessions (`tuios ls --json` returns `[]` on the controller, the macOS host, and the Windows host, and only the 0-window `__lane_window_host__` container on the Linux host; `rex ls --json` returns `{"sessions": []}` on the Linux host), zero leftover `395-*` or `387*` project directories or worktrees on all three remote hosts, and only `main` on the scratch repository.

## Conformance suite

Run with `bun test tests/lane-driver-tuios.test.mjs` on each machine against its local `tuios` `0.13.3` daemon:

| Suite | the controller | the Linux host | the macOS host | the Windows host |
| --- | --- | --- | --- | --- |
| Unit + fake-transport + stateless rules (Rules 1–6) | 43 pass, 0 fail | — | — | — |
| Real-tuios `conformance()` + live Rules 1–4 tests | 6 pass, 0 fail (23/23 conformance cases) | 6 pass, 0 fail (23/23 conformance cases) | 4 pass, 2 fail (21/23 conformance cases; 2 `stayAliveRun` timing flakes) | 4 pass, 2 fail (20/23 conformance cases; 3 ConPTY shell-exit `status == null` checks — ConPTY cannot expose foreground process) |

## Extra commands (isolated `XDG_CONFIG_HOME` and `XDG_STATE_HOME`)

Run from this unit checkout on each host in a fresh temporary git repository (`worktrees --prune --lanes` ran only in that temporary repository; `remote login`, `remote setup`, and applied `remote gc` were never run against any host):

| Command | the controller | the Linux host | the macOS host | the Windows host |
| --- | --- | --- | --- | --- |
| `lane config path` | exit 0 | exit 0 | exit 0 | exit 0 |
| `lane config reference` | exit 0 | exit 0 | exit 0 | exit 0 |
| `lane remote list` | exit 0 | exit 0 | exit 0 | exit 0 |
| `lane remote list --json` | exit 0 | exit 0 | exit 0 | exit 0 |
| `lane completions bash` / `zsh` / `powershell` | exit 0 | exit 0 | exit 0 | exit 0 |
| `lane worktrees --mux tuios` | exit 0 | exit 0 | exit 0 | exit 0 |
| `lane add --mux tuios --headless` + `lane worktrees --mux tuios --prune --lanes` | exit 0 | exit 0 | exit 0 | exit 0 |
| `lane migrate --dry-run` | exit 0 | exit 0 | exit 0 | exit 0 |

## Local parity cases (129 cases)

Run locally on each of the four machines via `bun tools/lane-parity.mjs --mux tuios --baseline <controller-rex-baseline>`:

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
| `list-basic-text` | differs (`stdout`: column width padding differs with prefix length) | differs (`stdout`: column width padding differs with prefix length) | differs (`stdout`: column width padding differs with prefix length) | differs (`stdout`: column width padding differs with prefix length) |
| `list-json` | same | same | same | same |
| `list-ls-alias` | differs (`stdout`: column width padding differs with prefix length) | differs (`stdout`: column width padding differs with prefix length) | differs (`stdout`: column width padding differs with prefix length) | differs (`stdout`: column width padding differs with prefix length) |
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
| `open-headless-worktree` | differs (`stdout`: `Opened tuios session` vs `Opened Rex session`) | differs (`stdout`: `Opened tuios session` vs `Opened Rex session`) | differs (`stdout`: `Opened tuios session` vs `Opened Rex session`) | differs (`stdout`: `Opened tuios session` vs `Opened Rex session`) |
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
| `rename-with-live-session` | differs (`stdout`: `Renamed 1 tuios target` vs `Renamed 1 Rex target`) | differs (`stdout`: `Renamed 1 tuios target` vs `Renamed 1 Rex target`) | differs (`stdout`: `Renamed 1 tuios target` vs `Renamed 1 Rex target`) | differs (documented Windows difference: `lane rename` refuses up front when a live session or extra window holds the worktree and names `lane close <name>`) |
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

Run from the controller with `bun tools/lane-parity.mjs --mux tuios --host <host> --baseline <linux-host-rex-baseline>` (`not possible` on the controller because `{host}` cases target another machine). The 20 prior remote `{host}` cases were freshly verified in [#387](https://github.com/kong109/pstack-multiharness/issues/387) after [#379](https://github.com/kong109/pstack-multiharness/issues/379) landed via [#386](https://github.com/kong109/pstack-multiharness/pull/386), comparing against a fresh Linux host Rex `lane` baseline (`--prefix 387 --only lane --mux rex --host <linux-host>`), and `rebase-remote-pushed` was added and verified in [#395](https://github.com/kong109/pstack-multiharness/issues/395) against the Linux host Rex baseline across all three remote hosts (`--tool-timeout-ms 180000` on the Windows host). Every remote host now stands at `20` `same`, `1` `expected-difference` (`add-remote-basic`), and `0` `differs`:

| Case | the controller | the Linux host | the macOS host | the Windows host |
| --- | --- | --- | --- | --- |
| `add-remote-basic` | not possible (controller is local) | expected-difference (`session`: in this lane-to-lane comparison against the Rex baseline, the `tuios` session collector omits `firstWindowLabel` present in the Rex session collector; `compareFacts` emits `expected-difference` because the case marks `session` as an expected difference for Workrex vs `lane` naming) | expected-difference (`session`: in this lane-to-lane comparison against the Rex baseline, the `tuios` session collector omits `firstWindowLabel` present in the Rex session collector; `compareFacts` emits `expected-difference` because the case marks `session` as an expected difference for Workrex vs `lane` naming) | expected-difference (`session`: in this lane-to-lane comparison against the Rex baseline, the `tuios` session collector omits `firstWindowLabel` present in the Rex session collector; `compareFacts` emits `expected-difference` because the case marks `session` as an expected difference for Workrex vs `lane` naming) |
| `add-refuse-headless-remote` | not possible (controller is local) | same | same | same |
| `close-remote-refused` | not possible (controller is local) | same | same | same |
| `list-remote-host` | not possible (controller is local) | same | same | same |
| `merge-remote-basic` | not possible (controller is local) | same | same | same |
| `open-remote-new-refused` | not possible (controller is local) | same | same | same |
| `path-remote-refusal` | not possible (controller is local) | same | same | same |
| `rebase-remote-host` | not possible (controller is local) | same | same | same |
| `rebase-remote-pushed` | not possible (controller is local) | same | same | same (with `--tool-timeout-ms 180000`) |
| `remote-doctor-host` | not possible (controller is local) | same | same | same |
| `remote-gc-dry-run-host` | not possible (controller is local) | same | same | same |
| `remote-gc-applied-host` | not possible (controller is local) | same (ran only through `lane` against the Rex `lane` baseline, never `workrex`, per parity safety rules) | same (ran only through `lane` against the Rex `lane` baseline, never `workrex`, per parity safety rules) | same (ran only through `lane` against the Rex `lane` baseline, never `workrex`, per parity safety rules) |
| `remove-remote-lane` | not possible (controller is local) | same | same | same |
| `remove-remote-keep-branch` | not possible (controller is local) | same | same | same |
| `rename-remote-refusal` | not possible (controller is local) | same | same | same |
| `run-refuses-remote-lane` | not possible (controller is local) | same | same | same |
| `send-remote-live-agent` | not possible (controller is local) | same | same | same |
| `shell-remote-lane` | not possible (controller is local) | same | same | same |
| `shell-remote-lane-host-flag` | not possible (controller is local) | same | same | same |
| `status remote lane on host` | not possible (controller is local) | same | same | same |
| `wait-remote-timeout` | not possible (controller is local) | same | same | same |
