# tuios driver verification results (unit 31)

Results from proving `lane --mux tuios` across the controller, the Linux host, the macOS host, and the Windows host against unit 31 checkouts (all running `tuios` `0.13.3`, control protocol v1).

## Summary

- **Baselines:** Generated fresh Rex baselines with `bun tools/lane-parity.mjs --only lane --mux rex --write-baseline <file>` on the controller (local cases), the Linux host (`{host}` cases), and the macOS host (`{host}` cases). Per the plan, the Windows host compares against the Linux host Rex baseline (for `{host}` cases) and the controller Rex baseline (for local cases).
- **Driver fixes landed in `plugins/pstack/skills/lane/scripts/lib/drivers/tuios.mjs`:**
  1. Append standard user bin directories (`$HOME/.local/bin`, `$HOME/.local/share/mise/shims`, `$HOME/.bun/bin`, `/opt/homebrew/bin`, `/usr/local/bin`) as a fallback `PATH` on remote POSIX `exec` calls when `opts.env.PATH` is not explicitly set, so non-interactive SSH daemons find `node`, `gh`, `git`, and `bun`.
  2. Retry remote `tuios cp` once without `XDG_CONFIG_HOME` when an isolated XDG config directory hides the running daemon host table (`names the host ...`).
  3. Stage Windows PowerShell `exec` scripts whose encoded command line exceeds 6000 characters via `tuios cp` and run a short self-cleaning `-EncodedCommand` wrapper, avoiding `cmd.exe` 8191-character truncation (`The command line is too long.`).
- **Tracked defects in other units:**
  - [#175](https://github.com/kong109/pstack-multiharness/issues/175) (`tools/lane-parity/env.mjs`): prepending `dirname(resolvedMuxBin)` reorders existing `PATH` entries and can shadow a working `node`; POSIX `exec` stub agent command fails `add --agent stub` executable preflight on local POSIX (`shell-refuses-local-lane`, `wait-timeout-local`, `wait-any-timeout-local`, `wait-status-working-timeout-local`, matching the Rex baseline).
  - [#298](https://github.com/kong109/pstack-multiharness/issues/298) (`tools/lane-parity/env.mjs`): Windows stub agent profile uses POSIX `command: "exec"` + `args: ["env", ...]`, causing the 15 Windows local agent-start cases and 10 Windows remote `{host}` agent-start cases to fail (`executable file not found in %PATH%`). Direct verification with a real Windows `node` agent profile confirmed `lane add --mux tuios --remote` succeeds on the Windows host in 14 s (exit 0). These Windows cases will be rerun after #298 lands.
  - [#299](https://github.com/kong109/pstack-multiharness/issues/299) (`plugins/pstack/skills/lane/scripts/lib/teardown.mjs`): when `driver.open` fails on the Windows host (48 ms), `removeLane` rollback runs 22 sequential PowerShell `exec` calls (~11 s rollback, ~21 s total, > 30 s under load), turning fast agent-start failures into 30 s parity timeouts.
- **macOS host daemon Keychain note:** On the macOS host, the running `tuios` daemon was started over SSH outside the GUI session, so `gh auth status` reports `The token in default is invalid` and `git clone` over HTTPS fails for the private scratch repository. Local cases on the macOS host do not require remote HTTPS clone and pass.
- **Cleanup verification:** Verified zero leftover `87*` sessions (`tuios ls --json` returns `[]` on all four hosts), zero temporary directories, and zero `87*` branches on the scratch repository.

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
| `add-local-basic` | same | same | same | differs (stub agent uses POSIX `exec`; tracked in #298) |
| `add-local-base-name-background-no-hooks-no-file-ops` | same | same | same | differs (stub agent uses POSIX `exec`; tracked in #298) |
| `add-local-prompt-inline` | same | same | same | differs (stub agent uses POSIX `exec`; tracked in #298) |
| `add-local-prompt-file-only` | same | same | same | differs (stub agent uses POSIX `exec`; tracked in #298) |
| `add-local-dry-run` | same | same | same | same |
| `add-local-count` | same | same | same | differs (stub agent uses POSIX `exec`; tracked in #298) |
| `add-local-foreach` | same | same | same | differs (stub agent uses POSIX `exec`; tracked in #298) |
| `add-local-open-if-exists` | same | same | same | differs (stub agent uses POSIX `exec`; tracked in #298) |
| `add-local-with-changes` | same | same | same | differs (stub agent uses POSIX `exec`; tracked in #298) |
| `add-refuse-fork-empty-store` | same | same | same | same |
| `add-refuse-headless-disallowed-flag` | same | same | same | same |
| `add-refuse-count-with-foreach` | same | same | same | same |
| `add-local-one-count-with-name` | same | same | same | differs (stub agent uses POSIX `exec`; tracked in #298) |
| `add-local-parent-session` | differs (`session`: tuios session adapter lists both parent session and window ref) | differs (`session`: tuios session adapter lists both parent session and window ref) | differs (`session`: tuios session adapter lists both parent session and window ref) | differs (stub agent uses POSIX `exec`; tracked in #298) |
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
| `close-open-window` | same | same | same | differs (stub agent uses POSIX `exec`; tracked in #298) |
| `close-already-closed-refused` | same | same | same | differs (stub agent uses POSIX `exec`; tracked in #298) |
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
| `open-headless-worktree` | differs (`stdout`: `Opened tuios session` vs `Opened Rex session`) | differs (`stdout`: `Opened tuios session` vs `Opened Rex session`) | differs (`stdout`: `Opened tuios session` vs `Opened Rex session`) | differs (stub agent uses POSIX `exec`; tracked in #298) |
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
| `remove-clean-windowed` | same | same | same | differs (stub agent uses POSIX `exec`; tracked in #298) |
| `rename-worktree-keeps-branch` | same | same | same | same |
| `rename-with-branch-flag` | same | same | same | same |
| `rename-with-short-b-flag` | same | same | same | same |
| `rename-same-handle-with-branch-flag` | same | same | same | same |
| `rename-with-live-session` | differs (`stdout`: `Renamed 1 tuios target` vs `Renamed 1 Rex target`) | differs (`stdout`: `Renamed 1 tuios target` vs `Renamed 1 Rex target`) | differs (`stdout`: `Renamed 1 tuios target` vs `Renamed 1 Rex target`) | differs (stub agent uses POSIX `exec`; tracked in #298) |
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
| `sync-files-all-headless-worktree` | same | same | same | differs (`files`: Windows symlink representation differs from POSIX baseline) |
| `wait-unknown-target` | same | same | same | same |
| `wait-timeout-local` | same | same | same | same |
| `wait-any-timeout-local` | same | same | same | same |
| `wait-status-working-timeout-local` | same | same | same | same |

## Remote `{host}` parity cases (19 cases)

Run from the controller with `bun tools/lane-parity.mjs --mux tuios --host <host> --baseline <host-rex-baseline>` (`not possible` on the controller because `{host}` cases target another machine):

| Case | the controller | the Linux host | the macOS host | the Windows host |
| --- | --- | --- | --- | --- |
| `add-remote-basic` | not possible (controller is local) | same | differs (remote `git clone` failed: SSH-started `tuios` daemon cannot access macOS Keychain for `gh`) | differs (timed out after 30 s: POSIX `exec` stub fails #298 and rollback takes ~21–30+ s #299) |
| `close-remote-refused` | not possible (controller is local) | same | differs (remote `git clone` failed: SSH-started `tuios` daemon cannot access macOS Keychain for `gh`) | differs (timed out after 30 s: POSIX `exec` stub fails #298 and rollback takes ~21–30+ s #299) |
| `list-remote-host` | not possible (controller is local) | same | differs (remote `git clone` failed: SSH-started `tuios` daemon cannot access macOS Keychain for `gh`) | differs (timed out after 30 s: POSIX `exec` stub fails #298 and rollback takes ~21–30+ s #299) |
| `merge-remote-basic` | not possible (controller is local) | same | same | same |
| `open-remote-new-refused` | not possible (controller is local) | same | differs (remote `git clone` failed: SSH-started `tuios` daemon cannot access macOS Keychain for `gh`) | differs (timed out after 30 s: POSIX `exec` stub fails #298 and rollback takes ~21–30+ s #299) |
| `path-remote-refusal` | not possible (controller is local) | same | same | same |
| `rebase-remote-host` | not possible (controller is local) | same | same | same |
| `remote-doctor-host` | not possible (controller is local) | same | same | same |
| `remote-gc-dry-run-host` | not possible (controller is local) | same | same | same |
| `remote-gc-applied-host` | not possible (controller is local) | lane only (ran only through `lane`, never `workrex`, per parity safety rules) | lane only (ran only through `lane`, never `workrex`, per parity safety rules) | lane only (ran only through `lane`, never `workrex`, per parity safety rules) |
| `remove-remote-lane` | not possible (controller is local) | same | differs (remote `git clone` failed: SSH-started `tuios` daemon cannot access macOS Keychain for `gh`) | differs (timed out after 30 s: POSIX `exec` stub fails #298 and rollback takes ~21–30+ s #299) |
| `remove-remote-keep-branch` | not possible (controller is local) | same | differs (remote `git clone` failed: SSH-started `tuios` daemon cannot access macOS Keychain for `gh`) | differs (timed out after 30 s: POSIX `exec` stub fails #298 and rollback takes ~21–30+ s #299) |
| `rename-remote-refusal` | not possible (controller is local) | same | same | same |
| `run-refuses-remote-lane` | not possible (controller is local) | same | same | same |
| `send-remote-headless-no-agent` | not possible (controller is local) | same | same | same |
| `shell-remote-lane` | not possible (controller is local) | same | same (expected Workrex difference: tty check) | differs (timed out after 30 s: POSIX `exec` stub fails #298 and rollback takes ~21–30+ s #299) |
| `shell-remote-lane-host-flag` | not possible (controller is local) | same | same (expected Workrex difference: tty check) | differs (timed out after 30 s: POSIX `exec` stub fails #298 and rollback takes ~21–30+ s #299) |
| `status remote lane on host` | not possible (controller is local) | same | differs (remote `git clone` failed: SSH-started `tuios` daemon cannot access macOS Keychain for `gh`) | differs (timed out after 30 s: POSIX `exec` stub fails #298 and rollback takes ~21–30+ s #299) |
| `wait-remote-timeout` | not possible (controller is local) | same | differs (remote `git clone` failed: SSH-started `tuios` daemon cannot access macOS Keychain for `gh`) | differs (timed out after 30 s: POSIX `exec` stub fails #298 and rollback takes ~21–30+ s #299) |
