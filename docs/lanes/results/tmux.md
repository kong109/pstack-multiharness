# tmux driver parity results

Verification results for unit 40 ([#89](https://github.com/kong109/pstack-multiharness/issues/89)), proving the local-only tmux driver (`plugins/pstack/skills/lane/scripts/lib/drivers/tmux.mjs`) on the controller against a fresh Rex `lane` baseline.

## Environment and method

- **Host:** the controller (tmux 3.8).
- **Binary under test:** `plugins/pstack/skills/lane/scripts/lane.mjs` from this checkout (no installed `lane` on `PATH`).
- **Conformance suite:** `bun test tests/lane-driver-tmux.test.mjs` passed all 57 tests (0 failed, 444 assertions), including the full `LaneDriver` conformance suite and a real-tmux ANSI capture test against a live isolated tmux server.
- **Rex baseline:** generated with `bun tools/lane-parity.mjs --prefix 89 --only lane --mux rex --write-baseline <file>` across all 129 local parity cases.
- **tmux parity run:** the initial unit 40 run executed `bun tools/lane-parity.mjs --prefix 89 --mux tmux --baseline <file>` across all 129 local parity cases using a temporary tmux-only `PATH` symlink before [#294](https://github.com/kong109/pstack-multiharness/issues/294) landed. After [#294](https://github.com/kong109/pstack-multiharness/issues/294) (PR #309), [#295](https://github.com/kong109/pstack-multiharness/issues/295) (PR #312), and [#316](https://github.com/kong109/pstack-multiharness/issues/316) (PR #321) landed, the [#315](https://github.com/kong109/pstack-multiharness/issues/315) rerun re-verified the two affected local cases (`add-local-parent-session` and `shell-refuses-local-lane`) with `--prefix 315` on the normal `PATH` and no temporary `PATH` workaround, and confirmed the three remote host cases (`remote-doctor-host`, `remote-gc-dry-run-host`, `remote-gc-applied-host`) stop at `loadHostTarget` preflight (exit `2`, `missing-host-mux`). The `injectMuxFlag` fix for [#316](https://github.com/kong109/pstack-multiharness/issues/316) is verified by unit tests in `tests/lane-parity-mux.test.mjs`. In [#396](https://github.com/kong109/pstack-multiharness/issues/396), after adding cross-driver display-name masking for `lane`-to-`lane` comparisons, a full 129-case local rerun (`--prefix 396m --mux tmux --baseline <file>` against a fresh `--prefix 396r --only lane --mux rex` baseline) exited `0` with `126` `same` (including `open-headless-worktree`, `rename-with-live-session`, and `reap-agents-force-lane-only`), `3` `not possible` (state-dependent `wait` cases), and `0` `differs`.
- **Remote `{host}` refusal:** verified directly with `node plugins/pstack/skills/lane/scripts/lane.mjs add --mux tmux --remote remote-host 89-remote-probe` in an isolated temporary repository and config directory. It exited `1` with `Error: tmux hosts local lanes only and cannot open a lane on "remote-host"`. Adding `--headless` with `--remote` fails earlier in `add.mjs` with `Error: --headless cannot be used with remote placement` (exit `1`) before `selectDriver` runs. Driver-level refusals for `exec`, `put`, `open`, `find`, `epoch`, and `adopt` with a non-null host are also verified by `tests/lane-driver-tmux.test.mjs`. In `tools/lane-parity.mjs --only lane --mux tmux --host <host>`, `loadHostTarget` exits `2` at preflight (`Error: host "<host>" has no "tmux" mapping configured in user lane config`) because remote hosts have no `tmux` mapping.
- **Agent state reporting:** per [status.md](../audit/status.md) A20 and [drivers/tmux.md](../drivers/tmux.md), tmux reports no agent state (`reportsState` always returns `false`, `status` returns `state: "unknown"` with `changedAt: null`). Tmux lanes never stall, and `lane wait` itself still honors `--timeout` (exits `1`). The parity runner (`tools/lane-parity/runner.mjs`) marks live-agent `wait` cases `not possible` whenever `!driver.reportsState()`.
- **Cleanup:** verified zero leftover `89`, `315`, `probe-315`, or `396m` tmux sessions, worktrees, branches, or temporary directories after the runs.

## Summary

- **Total parity cases:** 149 (129 local, 20 remote `{host}`)
- **`same`:** 125 (all local cases except the 3 state-dependent `wait` cases and 1 `lane only` case, which also matched the Rex `lane` baseline for 126 `same` in the live `--prefix 396m` run; includes `open-headless-worktree`, `rename-with-live-session`, `add-local-parent-session`, and `shell-refuses-local-lane`, all verified directly through `tools/lane-parity.mjs`)
- **`lane only`:** 1
- **`differs`:** 0
- **`not possible`:** 23 (3 state-dependent `wait` cases marked `not possible` when `!driver.reportsState()`; 20 remote `{host}` cases: 16 refused by `selectDriver` as local-only tmux, 1 `add-refuse-headless-remote` refused in `add.mjs` for `--headless` with `--remote` before `selectDriver` and at `loadHostTarget` preflight under `--host`, and 3 `remote` subcommands that exclude `tmux` and refuse at `loadHostTarget` preflight because remote hosts have no `tmux` mapping)
- **Defects in `drivers/tmux.mjs`:** 1 found and fixed in unit 40 (`capture()` passes `-e` to `tmux capture-pane` in both full and bounded modes so ANSI escape sequences are preserved per `docs/lanes/drivers/tmux.md` and audit A24); 0 new defects in the [#315](https://github.com/kong109/pstack-multiharness/issues/315) rerun.

## Open issues outside unit 40 ownership

None. Previously linked issues [#294](https://github.com/kong109/pstack-multiharness/issues/294) (PR #309), [#295](https://github.com/kong109/pstack-multiharness/issues/295) (PR #312), and [#316](https://github.com/kong109/pstack-multiharness/issues/316) (PR #321) have landed. The [#315](https://github.com/kong109/pstack-multiharness/issues/315) rerun verified [#294](https://github.com/kong109/pstack-multiharness/issues/294) and [#295](https://github.com/kong109/pstack-multiharness/issues/295) live on the two local cases and confirmed the three remote host cases stop at `loadHostTarget` preflight; [#316](https://github.com/kong109/pstack-multiharness/issues/316) is verified by unit tests in `tests/lane-parity-mux.test.mjs`.

## Parity cases

| Command | Case | Result | Detail |
| --- | --- | --- | --- |
| `add` | `add-headless-basic` | same |  |
| `add` | `add-headless-json` | same |  |
| `add` | `add-local-basic` | same |  |
| `add` | `add-local-base-name-background-no-hooks-no-file-ops` | same |  |
| `add` | `add-local-prompt-inline` | same |  |
| `add` | `add-local-prompt-file-only` | same |  |
| `add` | `add-local-dry-run` | same |  |
| `add` | `add-local-count` | same |  |
| `add` | `add-local-foreach` | same |  |
| `add` | `add-local-open-if-exists` | same |  |
| `add` | `add-local-with-changes` | same |  |
| `add` | `add-refuse-fork-empty-store` | same |  |
| `add` | `add-refuse-headless-disallowed-flag` | same |  |
| `add` | `add-refuse-count-with-foreach` | same |  |
| `add` | `add-local-one-count-with-name` | same |  |
| `add` | `add-local-parent-session` | same |  |
| `add` | `add-refuse-headless-with-agent` | same |  |
| `add` | `add-refuse-count-with-multiple-agents` | same |  |
| `add` | `add-refuse-pr-with-base` | same |  |
| `add` | `add-remote-basic` | not possible | Expected refusal: tmux hosts local lanes only (`Error: tmux hosts local lanes only and cannot open a lane on "<host>"`, exit 1). |
| `add` | `add-refuse-headless-remote` | not possible | Refused in `add.mjs` with `Error: --headless cannot be used with remote placement` (exit 1) before `selectDriver`; `tools/lane-parity.mjs --only lane --mux tmux --host <host>` exits `2` at `loadHostTarget` preflight (`host "<host>" has no "tmux" mapping configured in user lane config`). |
| `capture` | `capture-unknown-target` | same |  |
| `capture` | `capture-lines-short-unknown-target` | same |  |
| `capture` | `capture-lines-long-unknown-target` | same |  |
| `capture` | `capture-missing-name` | same |  |
| `close` | `close-nonexistent-exit` | same |  |
| `close` | `close-main-worktree-refused` | same |  |
| `close` | `close-headless-refused` | same |  |
| `close` | `close-open-window` | same |  |
| `close` | `close-already-closed-refused` | same |  |
| `close` | `close-remote-refused` | not possible | Expected refusal: tmux hosts local lanes only (`Error: tmux hosts local lanes only and cannot open a lane on "<host>"`, exit 1). |
| `completions` | `completions-bash` | same |  |
| `completions` | `completions-zsh` | same |  |
| `completions` | `completions-fish` | same |  |
| `completions` | `completions-powershell` | same |  |
| `completions` | `completions-elvish` | same |  |
| `config` | `config-path-exit` | same |  |
| `config` | `config-path-stdout` | same |  |
| `config` | `config-reference-exit` | same |  |
| `config` | `config-reference-stdout` | same |  |
| `init` | `init-creates-starter-config` | same |  |
| `init` | `init-refuses-existing-config` | same |  |
| `list` | `list-main-only-text` | same |  |
| `list` | `list-main-only-json` | same |  |
| `ls` | `list-main-only-ls-alias` | same |  |
| `list` | `list-main-only-no-match` | same |  |
| `list` | `list-main-only-no-match-json` | same |  |
| `list` | `list-basic-text` | same |  |
| `list` | `list-json` | same |  |
| `ls` | `list-ls-alias` | same |  |
| `list` | `list-filter-handle` | same |  |
| `list` | `list-filter-branch` | same |  |
| `list` | `list-filter-no-match` | same |  |
| `list` | `list-filter-no-match-json` | same |  |
| `list` | `list-remote-host` | not possible | Expected refusal: tmux hosts local lanes only (`Error: tmux hosts local lanes only and cannot open a lane on "<host>"`, exit 1). |
| `merge` | `merge-basic` | same |  |
| `merge` | `merge-keep` | same |  |
| `merge` | `merge-rebase` | same |  |
| `merge` | `merge-into-branch` | same |  |
| `merge` | `merge-conflict` | same |  |
| `merge` | `merge-nonexistent` | same |  |
| `merge` | `merge-keep-cleanup-conflict` | same |  |
| `merge` | `merge-remote-basic` | not possible | Expected refusal: tmux hosts local lanes only (`Error: tmux hosts local lanes only and cannot open a lane on "<host>"`, exit 1). |
| `open` | `open-missing-name-refused` | same |  |
| `open` | `open-mode-session-conflict` | same |  |
| `open` | `open-not-found-exits-1` | same |  |
| `open` | `open-new-session-mode-refused` | same |  |
| `open` | `open-headless-worktree` | same |  |
| `open` | `open-remote-new-refused` | not possible | Expected refusal: tmux hosts local lanes only (`Error: tmux hosts local lanes only and cannot open a lane on "<host>"`, exit 1). |
| `path` | `path-by-handle` | same |  |
| `path` | `path-by-branch-when-handle-differs` | same |  |
| `path` | `path-handle-before-branch` | same |  |
| `path` | `path-main-worktree` | same |  |
| `path` | `path-missing-worktree` | same |  |
| `path` | `path-missing-arg` | same |  |
| `path` | `path-remote-refusal` | not possible | Expected refusal: tmux hosts local lanes only (`Error: tmux hosts local lanes only and cannot open a lane on "<host>"`, exit 1). |
| `reap-agents` | `reap-agents-empty-default` | same |  |
| `reap-agents` | `reap-agents-empty-hours` | same |  |
| `reap-agents` | `reap-agents-force-lane-only` | lane only | Matched Rex `lane` baseline (`reap-agents --force` never runs through Workrex). |
| `rebase` | `rebase-clean-onto-updated-main` | same |  |
| `rebase` | `rebase-self-on-main-refused` | same |  |
| `rebase` | `rebase-nonexistent-worktree` | same |  |
| `rebase` | `rebase-conflict-exits-nonzero` | same |  |
| `rebase` | `rebase-remote-host` | not possible | Expected refusal: tmux hosts local lanes only (`Error: tmux hosts local lanes only and cannot open a lane on "<host>"`, exit 1). |
| `remote` | `remote-bare-exit` | same |  |
| `remote` | `remote-list-exit` | same |  |
| `remote` | `remote-list-json` | same |  |
| `remote` | `remote-logs-empty` | same |  |
| `remote` | `remote-doctor-host` | not possible | `remote doctor` excludes `tmux` (`REMOTE_MUXES = ["rex", "tuios", "herdr"]`, never calls `drivers/tmux.mjs`); `tools/lane-parity.mjs --only lane --mux tmux --host <host>` exits `2` at `loadHostTarget` preflight (`host "<host>" has no "tmux" mapping configured in user lane config`). |
| `remote` | `remote-gc-dry-run-host` | not possible | `remote gc` excludes `tmux` (`REMOTE_MUXES = ["rex", "tuios", "herdr"]`, never calls `drivers/tmux.mjs`); `tools/lane-parity.mjs --only lane --mux tmux --host <host>` exits `2` at `loadHostTarget` preflight (`host "<host>" has no "tmux" mapping configured in user lane config`). |
| `remote` | `remote-gc-applied-host` | not possible | `lane-only` mode case (`remote gc` without `--dry-run` never runs through Workrex); `remote gc` excludes `tmux` (`REMOTE_MUXES`) and `tools/lane-parity.mjs --only lane --mux tmux --host <host>` exits `2` at `loadHostTarget` preflight (`host "<host>" has no "tmux" mapping configured in user lane config`). |
| `remove` | `remove-nonexistent-exit` | same |  |
| `remove` | `remove-all-empty` | same |  |
| `remove` | `remove-gone-empty` | same |  |
| `remove` | `remove-conflict-all-gone` | same |  |
| `remove` | `remove-alias-rm-nonexistent` | same |  |
| `remove` | `remove-clean-headless` | same |  |
| `remove` | `remove-keep-branch` | same |  |
| `remove` | `remove-all-force` | same |  |
| `remove` | `remove-clean-windowed` | same |  |
| `remove` | `remove-remote-lane` | not possible | Expected refusal: tmux hosts local lanes only (`Error: tmux hosts local lanes only and cannot open a lane on "<host>"`, exit 1). |
| `remove` | `remove-remote-keep-branch` | not possible | Expected refusal: tmux hosts local lanes only (`Error: tmux hosts local lanes only and cannot open a lane on "<host>"`, exit 1). |
| `rename` | `rename-worktree-keeps-branch` | same |  |
| `rename` | `rename-with-branch-flag` | same |  |
| `rename` | `rename-with-short-b-flag` | same |  |
| `rename` | `rename-same-handle-with-branch-flag` | same |  |
| `rename` | `rename-with-live-session` | same |  |
| `rename` | `rename-refuses-same-handle-without-branch` | same |  |
| `rename` | `rename-refuses-main-worktree` | same |  |
| `rename` | `rename-refuses-not-found` | same |  |
| `rename` | `rename-refuses-handle-collision` | same |  |
| `rename` | `rename-refuses-branch-collision` | same |  |
| `rename` | `rename-refuses-missing-args` | same |  |
| `rename` | `rename-remote-refusal` | not possible | Expected refusal: tmux hosts local lanes only (`Error: tmux hosts local lanes only and cannot open a lane on "<host>"`, exit 1). |
| `resurrect` | `resurrect-empty-repo` | same |  |
| `resurrect` | `resurrect-dry-run-empty-repo` | same |  |
| `resurrect` | `resurrect-dry-run-with-headless-worktree` | same |  |
| `resurrect` | `resurrect-with-headless-worktree` | same |  |
| `run` | `run-missing-lane` | same |  |
| `run` | `run-headless-no-agent` | same |  |
| `run` | `run-refuses-remote-lane` | not possible | Expected refusal: tmux hosts local lanes only (`Error: tmux hosts local lanes only and cannot open a lane on "<host>"`, exit 1). |
| `send` | `send-missing-lane` | same |  |
| `send` | `send-headless-no-agent` | same |  |
| `send` | `send-until-without-wait` | same |  |
| `send` | `send-timeout-without-wait` | same |  |
| `send` | `send-text-and-file-conflict` | same |  |
| `send` | `send-remote-live-agent` | not possible | Expected refusal: tmux hosts local lanes only (`Error: tmux hosts local lanes only and cannot open a lane on "<host>"`, exit 1). |
| `shell` | `shell-missing-name` | same |  |
| `shell` | `shell-unknown-name` | same |  |
| `shell` | `shell-host-flag-unknown-name` | same |  |
| `shell` | `shell-refuses-local-lane` | same |  |
| `shell` | `shell-remote-lane` | not possible | Expected refusal: tmux hosts local lanes only (`Error: tmux hosts local lanes only and cannot open a lane on "<host>"`, exit 1). |
| `shell` | `shell-remote-lane-host-flag` | not possible | Expected refusal: tmux hosts local lanes only (`Error: tmux hosts local lanes only and cannot open a lane on "<host>"`, exit 1). |
| `status` | `status empty repository prints no active agents` | same |  |
| `status` | `status json empty repository` | same |  |
| `status` | `status all empty repository` | same |  |
| `status` | `status git empty repository` | same |  |
| `status` | `status unknown target exits 1` | same |  |
| `status` | `status unknown target json exits 1` | same |  |
| `status` | `status all with positional target exits 2` | same |  |
| `status` | `status remote lane on host` | not possible | Expected refusal: tmux hosts local lanes only (`Error: tmux hosts local lanes only and cannot open a lane on "<host>"`, exit 1). |
| `sync-files` | `sync-files-main-worktree-refused` | same |  |
| `sync-files` | `sync-files-all-no-worktrees` | same |  |
| `sync-files` | `sync-files-all-headless-worktree` | same |  |
| `wait` | `wait-unknown-target` | same |  |
| `wait` | `wait-timeout-local` | not possible | Parity runner (`tools/lane-parity/runner.mjs`) marks live-agent `wait` cases `not possible` when `!driver.reportsState()`; `lane wait` itself still honors `--timeout` (exits `1`) under tmux per [status.md](../audit/status.md) A20 (tmux lanes never stall). |
| `wait` | `wait-any-timeout-local` | not possible | Parity runner (`tools/lane-parity/runner.mjs`) marks live-agent `wait` cases `not possible` when `!driver.reportsState()`; `lane wait` itself still honors `--timeout` (exits `1`) under tmux per [status.md](../audit/status.md) A20 (tmux lanes never stall). |
| `wait` | `wait-status-working-timeout-local` | not possible | Parity runner (`tools/lane-parity/runner.mjs`) marks live-agent `wait` cases `not possible` when `!driver.reportsState()`; `lane wait` itself still honors `--timeout` (exits `1`) under tmux per [status.md](../audit/status.md) A20 (tmux lanes never stall). |
| `wait` | `wait-remote-timeout` | not possible | Expected refusal: tmux hosts local lanes only (`Error: tmux hosts local lanes only and cannot open a lane on "<host>"`, exit 1). |
