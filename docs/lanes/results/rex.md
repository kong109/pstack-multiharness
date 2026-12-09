# Rex driver verification results (unit 30)

Results from proving `lane --mux rex` across the controller, the Linux host, the macOS host, and the Windows host for unit 30 ([#86](https://github.com/kong109/pstack-multiharness/issues/86)).

## Summary

- **Binary under test:** `plugins/pstack/skills/lane/scripts/lane.mjs` from this unit checkout on each host (no installed `lane` on `PATH`).
- **Parity comparison:** Direct Workrex comparison (`bun tools/lane-parity.mjs --prefix 86 --mux rex`) on the controller, the Linux host, and the macOS host (both local and remote `{host}` runs). Because Workrex has no Windows build, remote `{host}` cases against the Windows host compare against the Linux host Workrex baseline (`--baseline`).
- **Local parity on POSIX hosts (129 cases):** Identical results on the controller, the Linux host, and the macOS host — 121 `same`, 4 expected Workrex differences (`config-path-stdout`, `config-reference-stdout`, `status json empty repository`, `status unknown target json exits 1`), 1 `lane only` (`reap-agents-force-lane-only`), and 3 `differs` (`list-json`, `list-filter-handle`, `list-filter-branch`, tracked in [#319](https://github.com/kong109/pstack-multiharness/issues/319)).
- **Local parity on the Windows host (129 cases):** Blocked in `tools/lane-parity/rex.mjs` because the harness builds `unix://C:\\...\\s.sock` for the isolated Rex server endpoint, which Go URL parsing rejects (exit 2); tracked in [#318](https://github.com/kong109/pstack-multiharness/issues/318). Direct `lane` standalone commands and the real-Rex conformance suite were run directly on the Windows host.
- **Remote `{host}` parity (19 cases):**
  - **the Linux host & the macOS host:** Identical results on both — 13 `same`, 2 expected Workrex differences (`shell-remote-lane`, `shell-remote-lane-host-flag`), 1 `lane only` (`remote-gc-applied-host`), and 3 `differs` (`add-remote-basic` tracked under [#230](https://github.com/kong109/pstack-multiharness/issues/230), plus `remote-doctor-host` and `remote-gc-dry-run-host` hitting [#295](https://github.com/kong109/pstack-multiharness/issues/295)).
  - **the Windows host:** 6 `same` (`merge-remote-basic`, `path-remote-refusal`, `rebase-remote-host`, `rename-remote-refusal`, `run-refuses-remote-lane`, `send-remote-headless-no-agent`), 1 `lane only` (`remote-gc-applied-host`), 2 `differs` hitting [#295](https://github.com/kong109/pstack-multiharness/issues/295), and 10 `add`-backed cases timed out at the 30 s parity tool timeout because each `rex` CLI invocation to the Windows host takes ~885 ms (vs ~66 ms to the Linux host). Verified directly without the 30 s parity cap: `lane add --mux rex --remote <windows-host> --background -C` exited `0` in 85 s, and `lane remove --force` exited `0` cleanly.
- **Driver fix in `plugins/pstack/skills/lane/scripts/lib/drivers/rex.mjs`:** Cache the resolved working Rex session ID per host in `exec()` (revalidating once on stale-session errors) to eliminate a redundant `rex ls --json` round-trip on every remote `exec()` call.
- **Linked issues outside unit 30 ownership:**
  - [#230](https://github.com/kong109/pstack-multiharness/issues/230) (`plugins/pstack/skills/lane/scripts/lib/commands/add.mjs`): `add-remote-basic` opens a `wr-`-prefixed session whereas Workrex opens an unprefixed window.
  - [#295](https://github.com/kong109/pstack-multiharness/issues/295) (`tools/lane-parity/mux.mjs`): `injectMuxFlag` injects `--mux` into `remote doctor` and `remote gc`, causing exit 2.
  - [#318](https://github.com/kong109/pstack-multiharness/issues/318) (`tools/lane-parity/rex.mjs`): isolated Rex server endpoint `unix://C:\\...\\s.sock` fails Go URL parsing on the Windows host.
  - [#319](https://github.com/kong109/pstack-multiharness/issues/319) (`plugins/pstack/skills/lane/scripts/lib/commands/list.mjs`): `list --json` reports `mode: "session"` instead of Workrex `mode: "window"` for headless worktrees.
- **Cleanup verification:** Verified zero leftover `86-*` or `probe-86-*` Rex sessions, worktrees, temporary directories, or scratch repository branches on the controller, the Linux host, the macOS host, and the Windows host.

## Conformance suite

Run with `bun test tests/lane-driver-rex.test.mjs` against each host's local Rex server:

| Suite | the controller | the Linux host | the macOS host | the Windows host |
| --- | --- | --- | --- | --- |
| Unit + fake-transport tests | 54 pass, 0 fail | 53 pass, 0 fail | 53 pass, 0 fail | 53 pass, 0 fail |
| Real-Rex `conformance()` + `parentSession` tests | 2 pass, 0 fail (23/23 conformance cases) | 2 pass, 0 fail (23/23 conformance cases) | 2 pass, 0 fail (23/23 conformance cases) | 1 pass, 1 fail (20/23 conformance cases: `open` two-window marker capture, `status` OSC 7501 state trigger, `watch` OSC 7501 state trigger under Windows ConPTY) |

## Extra commands (isolated `XDG_CONFIG_HOME` and `XDG_STATE_HOME`)

Run from this unit checkout on each host in a fresh temporary git repository (`worktrees --prune --lanes` ran only in that temporary repository; `remote login`, `remote setup`, and applied `remote gc` were never run against any host):

| Command | the controller | the Linux host | the macOS host | the Windows host |
| --- | --- | --- | --- | --- |
| `lane config path` | exit 0 | exit 0 | exit 0 | exit 0 |
| `lane config reference` | exit 0 | exit 0 | exit 0 | exit 0 |
| `lane completions` (`bash` / `zsh` / `powershell`) | exit 0 | exit 0 | exit 0 | exit 0 |
| `lane remote list` | exit 0 | exit 0 | exit 0 | exit 0 |
| `lane migrate --dry-run` | exit 0 | exit 0 | exit 0 | exit 0 |
| `lane worktrees` | exit 0 | exit 0 | exit 0 | exit 0 |
| `lane add --headless` + `lane worktrees --prune --lanes` | exit 0 | exit 0 | exit 0 | exit 0 |

## Local parity cases (129 cases)

Run locally on each machine via `bun tools/lane-parity.mjs --prefix 86 --mux rex` (with `--baseline <linux-local-baseline>` on the Windows host):

| Case | the controller | the Linux host | the macOS host | the Windows host |
| --- | --- | --- | --- | --- |
| `add-headless-basic` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `add-headless-json` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `add-local-basic` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `add-local-base-name-background-no-hooks-no-file-ops` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `add-local-prompt-inline` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `add-local-prompt-file-only` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `add-local-dry-run` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `add-local-count` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `add-local-foreach` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `add-local-open-if-exists` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `add-local-with-changes` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `add-refuse-fork-empty-store` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `add-refuse-headless-disallowed-flag` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `add-refuse-count-with-foreach` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `add-local-one-count-with-name` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `add-local-parent-session` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `add-refuse-headless-with-agent` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `add-refuse-count-with-multiple-agents` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `add-refuse-pr-with-base` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `capture-unknown-target` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `capture-lines-short-unknown-target` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `capture-lines-long-unknown-target` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `capture-missing-name` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `close-nonexistent-exit` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `close-main-worktree-refused` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `close-headless-refused` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `close-open-window` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `close-already-closed-refused` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `completions-bash` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `completions-zsh` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `completions-fish` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `completions-powershell` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `completions-elvish` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `config-path-exit` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `config-path-stdout` | differs (expected Workrex difference: stdout: lane stores user config under lane/config.yaml instead of workrex/config.yaml) | differs (expected Workrex difference: stdout: lane stores user config under lane/config.yaml instead of workrex/config.yaml) | differs (expected Workrex difference: stdout: lane stores user config under lane/config.yaml instead of workrex/config.yaml) | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `config-reference-exit` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `config-reference-stdout` | differs (expected Workrex difference: stdout: lane prints the .lane.yaml reference without dropped Workrex keys) | differs (expected Workrex difference: stdout: lane prints the .lane.yaml reference without dropped Workrex keys) | differs (expected Workrex difference: stdout: lane prints the .lane.yaml reference without dropped Workrex keys) | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `init-creates-starter-config` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `init-refuses-existing-config` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `list-main-only-text` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `list-main-only-json` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `list-main-only-ls-alias` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `list-main-only-no-match` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `list-main-only-no-match-json` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `list-basic-text` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `list-json` | differs (`json`: `mode` is `session` vs Workrex `window` for headless worktree; see [#319](https://github.com/kong109/pstack-multiharness/issues/319)) | differs (`json`: `mode` is `session` vs Workrex `window` for headless worktree; see [#319](https://github.com/kong109/pstack-multiharness/issues/319)) | differs (`json`: `mode` is `session` vs Workrex `window` for headless worktree; see [#319](https://github.com/kong109/pstack-multiharness/issues/319)) | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `list-ls-alias` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `list-filter-handle` | differs (`json`: `mode` is `session` vs Workrex `window` for headless worktree; see [#319](https://github.com/kong109/pstack-multiharness/issues/319)) | differs (`json`: `mode` is `session` vs Workrex `window` for headless worktree; see [#319](https://github.com/kong109/pstack-multiharness/issues/319)) | differs (`json`: `mode` is `session` vs Workrex `window` for headless worktree; see [#319](https://github.com/kong109/pstack-multiharness/issues/319)) | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `list-filter-branch` | differs (`json`: `mode` is `session` vs Workrex `window` for headless worktree; see [#319](https://github.com/kong109/pstack-multiharness/issues/319)) | differs (`json`: `mode` is `session` vs Workrex `window` for headless worktree; see [#319](https://github.com/kong109/pstack-multiharness/issues/319)) | differs (`json`: `mode` is `session` vs Workrex `window` for headless worktree; see [#319](https://github.com/kong109/pstack-multiharness/issues/319)) | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `list-filter-no-match` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `list-filter-no-match-json` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `merge-basic` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `merge-keep` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `merge-rebase` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `merge-into-branch` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `merge-conflict` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `merge-nonexistent` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `merge-keep-cleanup-conflict` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `open-missing-name-refused` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `open-mode-session-conflict` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `open-not-found-exits-1` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `open-new-session-mode-refused` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `open-headless-worktree` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `path-by-handle` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `path-by-branch-when-handle-differs` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `path-handle-before-branch` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `path-main-worktree` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `path-missing-worktree` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `path-missing-arg` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `reap-agents-empty-default` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `reap-agents-empty-hours` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `reap-agents-force-lane-only` | lane only | lane only | lane only | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `rebase-clean-onto-updated-main` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `rebase-self-on-main-refused` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `rebase-nonexistent-worktree` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `rebase-conflict-exits-nonzero` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `remote-bare-exit` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `remote-list-exit` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `remote-list-json` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `remote-logs-empty` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `remove-nonexistent-exit` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `remove-all-empty` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `remove-gone-empty` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `remove-conflict-all-gone` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `remove-alias-rm-nonexistent` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `remove-clean-headless` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `remove-keep-branch` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `remove-all-force` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `remove-clean-windowed` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `rename-worktree-keeps-branch` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `rename-with-branch-flag` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `rename-with-short-b-flag` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `rename-same-handle-with-branch-flag` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `rename-with-live-session` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `rename-refuses-same-handle-without-branch` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `rename-refuses-main-worktree` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `rename-refuses-not-found` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `rename-refuses-handle-collision` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `rename-refuses-branch-collision` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `rename-refuses-missing-args` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `resurrect-empty-repo` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `resurrect-dry-run-empty-repo` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `resurrect-dry-run-with-headless-worktree` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `resurrect-with-headless-worktree` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `run-missing-lane` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `run-headless-no-agent` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `send-missing-lane` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `send-headless-no-agent` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `send-until-without-wait` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `send-timeout-without-wait` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `send-text-and-file-conflict` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `shell-missing-name` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `shell-unknown-name` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `shell-host-flag-unknown-name` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `shell-refuses-local-lane` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `status empty repository prints no active agents` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `status json empty repository` | differs (expected Workrex difference: json: lane includes unreachable array instead of Workrex hook-file diagnostics) | differs (expected Workrex difference: json: lane includes unreachable array instead of Workrex hook-file diagnostics) | differs (expected Workrex difference: json: lane includes unreachable array instead of Workrex hook-file diagnostics) | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `status all empty repository` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `status git empty repository` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `status unknown target exits 1` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `status unknown target json exits 1` | differs (expected Workrex difference: json: lane includes unreachable array instead of Workrex hook-file diagnostics) | differs (expected Workrex difference: json: lane includes unreachable array instead of Workrex hook-file diagnostics) | differs (expected Workrex difference: json: lane includes unreachable array instead of Workrex hook-file diagnostics) | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `status all with positional target exits 2` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `sync-files-main-worktree-refused` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `sync-files-all-no-worktrees` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `sync-files-all-headless-worktree` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `wait-unknown-target` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `wait-timeout-local` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `wait-any-timeout-local` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |
| `wait-status-working-timeout-local` | same | same | same | not possible (harness isolated Rex server fails on Windows `unix://` socket URL; see [#318](https://github.com/kong109/pstack-multiharness/issues/318)) |

## Remote `{host}` parity cases (19 cases)

Run from the controller with `bun tools/lane-parity.mjs --prefix 86 --mux rex --host <host>` (using the Linux host Workrex baseline for the Windows host):

| Case | the controller | the Linux host | the macOS host | the Windows host |
| --- | --- | --- | --- | --- |
| `add-remote-basic` | not possible (the controller is local) | differs (`session`: `lane` opens session `wr-<PREFIX>-rem` vs Workrex window `<PREFIX>-rem`; see [#230](https://github.com/kong109/pstack-multiharness/issues/230)) | differs (`session`: `lane` opens session `wr-<PREFIX>-rem` vs Workrex window `<PREFIX>-rem`; see [#230](https://github.com/kong109/pstack-multiharness/issues/230)) | differs (timed out after 30 s: each `rex` CLI call to the Windows host takes ~885 ms; direct `lane add --mux rex --remote` succeeded in 85 s) |
| `close-remote-refused` | not possible (the controller is local) | same | same | differs (timed out after 30 s: each `rex` CLI call to the Windows host takes ~885 ms; direct `lane add --mux rex --remote` succeeded in 85 s) |
| `list-remote-host` | not possible (the controller is local) | same | same | differs (timed out after 30 s: each `rex` CLI call to the Windows host takes ~885 ms; direct `lane add --mux rex --remote` succeeded in 85 s) |
| `merge-remote-basic` | not possible (the controller is local) | same | same | same |
| `open-remote-new-refused` | not possible (the controller is local) | same | same | differs (timed out after 30 s: each `rex` CLI call to the Windows host takes ~885 ms; direct `lane add --mux rex --remote` succeeded in 85 s) |
| `path-remote-refusal` | not possible (the controller is local) | same | same | same |
| `rebase-remote-host` | not possible (the controller is local) | same | same | same |
| `remote-doctor-host` | not possible (the controller is local) | differs (`exit`: expected 0, got 2 — harness injects `--mux`; see [#295](https://github.com/kong109/pstack-multiharness/issues/295)) | differs (`exit`: expected 0, got 2 — harness injects `--mux`; see [#295](https://github.com/kong109/pstack-multiharness/issues/295)) | differs (`exit`: expected 0, got 2 — harness injects `--mux`; see [#295](https://github.com/kong109/pstack-multiharness/issues/295)) |
| `remote-gc-dry-run-host` | not possible (the controller is local) | differs (`exit`: expected 0, got 2 — harness injects `--mux`; see [#295](https://github.com/kong109/pstack-multiharness/issues/295)) | differs (`exit`: expected 0, got 2 — harness injects `--mux`; see [#295](https://github.com/kong109/pstack-multiharness/issues/295)) | differs (`exit`: expected 0, got 2 — harness injects `--mux`; see [#295](https://github.com/kong109/pstack-multiharness/issues/295)) |
| `remote-gc-applied-host` | not possible (the controller is local) | lane only (never runs through Workrex) | lane only (never runs through Workrex) | lane only (never runs through Workrex) |
| `remove-remote-lane` | not possible (the controller is local) | same | same | differs (timed out after 30 s: each `rex` CLI call to the Windows host takes ~885 ms; direct `lane add --mux rex --remote` succeeded in 85 s) |
| `remove-remote-keep-branch` | not possible (the controller is local) | same | same | differs (timed out after 30 s: each `rex` CLI call to the Windows host takes ~885 ms; direct `lane add --mux rex --remote` succeeded in 85 s) |
| `rename-remote-refusal` | not possible (the controller is local) | same | same | same |
| `run-refuses-remote-lane` | not possible (the controller is local) | same | same | same |
| `send-remote-headless-no-agent` | not possible (the controller is local) | same | same | same |
| `shell-remote-lane` | not possible (the controller is local) | differs (expected Workrex difference: exit: workrex checks stdin is a tty before opening a remote shell; lane opens the remote shell session directly through the multiplexer driver) | differs (expected Workrex difference: exit: workrex checks stdin is a tty before opening a remote shell; lane opens the remote shell session directly through the multiplexer driver) | differs (timed out after 30 s: each `rex` CLI call to the Windows host takes ~885 ms; direct `lane add --mux rex --remote` succeeded in 85 s) |
| `shell-remote-lane-host-flag` | not possible (the controller is local) | differs (expected Workrex difference: exit: workrex checks stdin is a tty before opening a remote shell; lane accepts --host as a no-op and opens the remote shell session directly through the multiplexer driver) | differs (expected Workrex difference: exit: workrex checks stdin is a tty before opening a remote shell; lane accepts --host as a no-op and opens the remote shell session directly through the multiplexer driver) | differs (timed out after 30 s: each `rex` CLI call to the Windows host takes ~885 ms; direct `lane add --mux rex --remote` succeeded in 85 s) |
| `status remote lane on host` | not possible (the controller is local) | same | same | differs (timed out after 30 s: each `rex` CLI call to the Windows host takes ~885 ms; direct `lane add --mux rex --remote` succeeded in 85 s) |
| `wait-remote-timeout` | not possible (the controller is local) | same | same | differs (timed out after 30 s: each `rex` CLI call to the Windows host takes ~885 ms; direct `lane add --mux rex --remote` succeeded in 85 s) |
