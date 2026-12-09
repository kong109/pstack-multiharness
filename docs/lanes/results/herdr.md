# herdr driver verification results (unit 32)

Results from proving `lane --mux herdr` across the controller, the Linux host, the macOS host, and the Windows host against unit 32 checkouts (`herdr` `0.9.5` on the controller, the Linux host, and the macOS host; `herdr` `0.9.4-preview.2026-10-14-fbd2ae23927f` on the Windows host; all on protocol 22).

## Summary

- **Baselines:** Generated fresh Rex baselines with `bun tools/lane-parity.mjs --only lane --mux rex --write-baseline <file>` on the controller (local cases), the Linux host (local and `{host}` cases), and the macOS host (`{host}` cases). Per the plan, the Windows host compares against the Linux host Rex baseline (for `{host}` cases) and the controller Rex baseline (for local cases); the macOS host local run also compares against the controller Rex baseline (cross-host macOS baseline, since `rex` is not on `PATH` on the macOS host).
- **Driver fix landed in `plugins/pstack/skills/lane/scripts/lib/drivers/herdr.mjs`:**
  1. Added `resolveHerdrSpawnEnv` in `createDefaultTransport`: `herdr --machine <host>` loads its saved SSH machine registry from `$XDG_STATE_HOME/herdr/client/endpoints.json` (falling back to `%LOCALAPPDATA%\herdr\client\endpoints.json`, `%USERPROFILE%\AppData\Local\herdr\client\endpoints.json`, or `$HOME/.local/state/herdr/client/endpoints.json` when `XDG_STATE_HOME` is unset). Whenever a caller sets `XDG_STATE_HOME` (including empty `""`) without provisioning `herdr/client/endpoints.json` there and a default registry exists (on POSIX or Windows), the driver omits all case variants of `XDG_STATE_HOME` for `--machine` calls so remote lookups resolve against the default registry.
- **Tracked defects in other units:**
  - [#313](https://github.com/kong109/pstack-multiharness/issues/313) (`tools/lane-parity/runner.mjs`): `DEFAULT_TOOL_TIMEOUT_MS` is hardcoded to 30 s for both local and `--host` remote runs. Because each `herdr --machine <host>` call spawns a fresh SSH bridge (~2.2–2.8 s per remote `exec` on the Linux host, ~6–12 s on the Windows host), multi-step `lane add --mux herdr --remote` calls exceed 30 s and are killed with `SIGKILL`.
  - [#324](https://github.com/kong109/pstack-multiharness/issues/324) (`plugins/pstack/skills/lane/scripts/lib/teardown.mjs`): on the Windows host, `remove-clean-windowed` exits `1` when removing a recently closed windowed worktree because the closing pane briefly holds a directory lock.
  - [#325](https://github.com/kong109/pstack-multiharness/issues/325) (`plugins/pstack/skills/lane/scripts/lib/commands/rename.mjs`): on the Windows host, `rename-with-live-session` exits `1` because `git worktree move` fails while a live pane holds the worktree cwd open.
  - [#294](https://github.com/kong109/pstack-multiharness/issues/294), [#295](https://github.com/kong109/pstack-multiharness/issues/295), [#298](https://github.com/kong109/pstack-multiharness/issues/298), [#299](https://github.com/kong109/pstack-multiharness/issues/299): merged from `main` before the final local parity runs across all four hosts.
- **Host environment notes:**
  - **the macOS host:** The running `herdr` daemon was started outside the GUI session, so `gh auth status` reports an invalid/locked macOS Keychain token and HTTPS `git clone` of the private scratch repository fails in remote `{host}` `add` cases. Local cases on the macOS host do not require remote HTTPS clone and pass (`124` `same`, `4` display-only `differs`, `1` `lane only`, matching the controller and the Linux host).
  - **the Windows host:** `herdr` `0.9.4-preview` on Windows ConPTY does not report child foreground processes in `pane process-info` (always lists `pwsh.exe`), so `status()` returns `null` for unreported non-shell commands run inside `pwsh.exe` (5 conformance cases). Three additional conformance cases timed out on PowerShell prompt startup / multi-open SSH latency. Local parity recorded `121` `same`, `7` `differs`, `1` `lane only`.
- **Cleanup verification:** Verified zero leftover `probe-88*`, `lane-conf-*`, or `lane-exec-*` workspaces or tabs across all four hosts (`herdr api snapshot`), zero temporary directories, and zero `probe-88*` branches on the scratch repository.

## Conformance suite

Run with `conformance()` from `plugins/pstack/skills/lane/scripts/lib/drivers/contract.mjs` (controller via `bun test tests/lane-driver-herdr.test.mjs`; remote hosts from the controller via `herdr --machine <host>`):

| Suite | the controller | the Linux host | the macOS host | the Windows host |
| --- | --- | --- | --- | --- |
| Unit + fake-transport + helper tests | 48 pass, 0 fail | — | — | — |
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
| `add-local-with-changes` | same | same | same | differs (`files`: Windows worktree snapshot includes `.lane-parity-agent/claude/...`) |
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
| `remove-clean-windowed` | same | same | same | differs (`exit`: expected `0`, got `1`; Windows directory lock while pane closes; tracked in [#324](https://github.com/kong109/pstack-multiharness/issues/324)) |
| `rename-worktree-keeps-branch` | same | same | same | same |
| `rename-with-branch-flag` | same | same | same | same |
| `rename-with-short-b-flag` | same | same | same | same |
| `rename-same-handle-with-branch-flag` | same | same | same | same |
| `rename-with-live-session` | differs (`stdout`: `Renamed 1 herdr target` vs `Renamed 1 Rex target`) | differs (`stdout`: `Renamed 1 herdr target` vs `Renamed 1 Rex target`) | differs (`stdout`: `Renamed 1 herdr target` vs `Renamed 1 Rex target`) | differs (`exit`: expected `0`, got `1`; Windows holds cwd lock on live pane during `git worktree move`; tracked in [#325](https://github.com/kong109/pstack-multiharness/issues/325)) |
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
| `sync-files-all-headless-worktree` | same | same | same | differs (`files`: Windows symlink vs copy materialization differs from POSIX baseline) |
| `wait-unknown-target` | same | same | same | same |
| `wait-timeout-local` | same | same | same | same |
| `wait-any-timeout-local` | same | same | same | same |
| `wait-status-working-timeout-local` | same | same | same | same |

## Remote `{host}` parity cases (19 cases)

Run from the controller via `bun tools/lane-parity.mjs --host <host> --mux herdr --baseline <rex-baseline>` (the controller has no remote `{host}` column of its own):

| Case | the controller | the Linux host | the macOS host | the Windows host |
| --- | --- | --- | --- | --- |
| `add-remote-basic` | not possible (controller is the local host) | differs (`timeout`: `lane add --mux herdr --remote` exceeded 30 s parity `DEFAULT_TOOL_TIMEOUT_MS`; tracked in #313) | differs (`exit: 1` in remote `add`: macOS host `herdr` daemon runs outside the GUI session so macOS Keychain blocks `gh` HTTPS clone) | differs (`timeout`: `lane add --mux herdr --remote` exceeded 30 s parity `DEFAULT_TOOL_TIMEOUT_MS`; tracked in #313) |
| `close-remote-refused` | not possible (controller is the local host) | differs (`timeout`: `lane add --mux herdr --remote` exceeded 30 s parity `DEFAULT_TOOL_TIMEOUT_MS`; tracked in #313) | differs (`exit: 1` in remote `add`: macOS host `herdr` daemon runs outside the GUI session so macOS Keychain blocks `gh` HTTPS clone) | differs (`timeout`: `lane add --mux herdr --remote` exceeded 30 s parity `DEFAULT_TOOL_TIMEOUT_MS`; tracked in #313) |
| `list-remote-host` | not possible (controller is the local host) | differs (`timeout`: `lane add --mux herdr --remote` exceeded 30 s parity `DEFAULT_TOOL_TIMEOUT_MS`; tracked in #313) | differs (`exit: 1` in remote `add`: macOS host `herdr` daemon runs outside the GUI session so macOS Keychain blocks `gh` HTTPS clone) | differs (`timeout`: `lane add --mux herdr --remote` exceeded 30 s parity `DEFAULT_TOOL_TIMEOUT_MS`; tracked in #313) |
| `merge-remote-basic` | not possible (controller is the local host) | same (setup refused `--headless --remote` on both drivers) | same (setup refused `--headless --remote` on both drivers) | same (setup refused `--headless --remote` on both drivers) |
| `open-remote-new-refused` | not possible (controller is the local host) | differs (`timeout`: `lane add --mux herdr --remote` exceeded 30 s parity `DEFAULT_TOOL_TIMEOUT_MS`; tracked in #313) | differs (`exit: 1` in remote `add`: macOS host `herdr` daemon runs outside the GUI session so macOS Keychain blocks `gh` HTTPS clone) | differs (`timeout`: `lane add --mux herdr --remote` exceeded 30 s parity `DEFAULT_TOOL_TIMEOUT_MS`; tracked in #313) |
| `path-remote-refusal` | not possible (controller is the local host) | same (setup refused `--headless --remote` on both drivers) | same (setup refused `--headless --remote` on both drivers) | same (setup refused `--headless --remote` on both drivers) |
| `rebase-remote-host` | not possible (controller is the local host) | same (setup refused `--headless --remote` on both drivers) | same (setup refused `--headless --remote` on both drivers) | same (setup refused `--headless --remote` on both drivers) |
| `remote-doctor-host` | not possible (controller is the local host) | same | same | same |
| `remote-gc-dry-run-host` | not possible (controller is the local host) | same | same | same |
| `remote-gc-applied-host` | not possible (controller is the local host) | not possible (applied remote gc is forbidden by parity safety rules; dry-run only) | not possible (applied remote gc is forbidden by parity safety rules; dry-run only) | not possible (applied remote gc is forbidden by parity safety rules; dry-run only) |
| `remove-remote-lane` | not possible (controller is the local host) | differs (`timeout`: `lane add --mux herdr --remote` exceeded 30 s parity `DEFAULT_TOOL_TIMEOUT_MS`; tracked in #313) | differs (`exit: 1` in remote `add`: macOS host `herdr` daemon runs outside the GUI session so macOS Keychain blocks `gh` HTTPS clone) | differs (`timeout`: `lane add --mux herdr --remote` exceeded 30 s parity `DEFAULT_TOOL_TIMEOUT_MS`; tracked in #313) |
| `remove-remote-keep-branch` | not possible (controller is the local host) | differs (`timeout`: `lane add --mux herdr --remote` exceeded 30 s parity `DEFAULT_TOOL_TIMEOUT_MS`; tracked in #313) | differs (`exit: 1` in remote `add`: macOS host `herdr` daemon runs outside the GUI session so macOS Keychain blocks `gh` HTTPS clone) | differs (`timeout`: `lane add --mux herdr --remote` exceeded 30 s parity `DEFAULT_TOOL_TIMEOUT_MS`; tracked in #313) |
| `rename-remote-refusal` | not possible (controller is the local host) | same (setup refused `--headless --remote` on both drivers) | same (setup refused `--headless --remote` on both drivers) | same (setup refused `--headless --remote` on both drivers) |
| `run-refuses-remote-lane` | not possible (controller is the local host) | same (setup refused `--headless --remote` on both drivers) | same (setup refused `--headless --remote` on both drivers) | same (setup refused `--headless --remote` on both drivers) |
| `send-remote-headless-no-agent` | not possible (controller is the local host) | same (setup refused `--headless --remote` on both drivers) | same (setup refused `--headless --remote` on both drivers) | same (setup refused `--headless --remote` on both drivers) |
| `shell-remote-lane` | not possible (controller is the local host) | differs (`timeout`: `lane add --mux herdr --remote` exceeded 30 s parity `DEFAULT_TOOL_TIMEOUT_MS`; tracked in #313) | differs (`exit: 1` in remote `add` setup: macOS host `herdr` daemon runs outside the GUI session so macOS Keychain blocks `gh` HTTPS clone) | differs (`timeout`: `lane add --mux herdr --remote` exceeded 30 s parity `DEFAULT_TOOL_TIMEOUT_MS`; tracked in #313) |
| `shell-remote-lane-host-flag` | not possible (controller is the local host) | differs (`timeout`: `lane add --mux herdr --remote` exceeded 30 s parity `DEFAULT_TOOL_TIMEOUT_MS`; tracked in #313) | differs (`exit: 1` in remote `add` setup: macOS host `herdr` daemon runs outside the GUI session so macOS Keychain blocks `gh` HTTPS clone) | differs (`timeout`: `lane add --mux herdr --remote` exceeded 30 s parity `DEFAULT_TOOL_TIMEOUT_MS`; tracked in #313) |
| `status remote lane on host` | not possible (controller is the local host) | differs (`timeout`: `lane add --mux herdr --remote` exceeded 30 s parity `DEFAULT_TOOL_TIMEOUT_MS`; tracked in #313) | differs (`exit: 1` in remote `add`: macOS host `herdr` daemon runs outside the GUI session so macOS Keychain blocks `gh` HTTPS clone) | differs (`timeout`: `lane add --mux herdr --remote` exceeded 30 s parity `DEFAULT_TOOL_TIMEOUT_MS`; tracked in #313) |
| `wait-remote-timeout` | not possible (controller is the local host) | differs (`timeout`: `lane add --mux herdr --remote` exceeded 30 s parity `DEFAULT_TOOL_TIMEOUT_MS`; tracked in #313) | differs (`exit: 1` in remote `add`: macOS host `herdr` daemon runs outside the GUI session so macOS Keychain blocks `gh` HTTPS clone) | differs (`timeout`: `lane add --mux herdr --remote` exceeded 30 s parity `DEFAULT_TOOL_TIMEOUT_MS`; tracked in #313) |
