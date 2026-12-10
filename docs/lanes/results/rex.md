# Rex driver verification results (unit 30)

Results from proving `lane --mux rex` across the controller, the Linux host, the macOS host, and the Windows host for unit 30 ([#86](https://github.com/kong109/pstack-multiharness/issues/86)), refreshed in [#338](https://github.com/kong109/pstack-multiharness/issues/338) after [#313](https://github.com/kong109/pstack-multiharness/issues/313), [#316](https://github.com/kong109/pstack-multiharness/issues/316), [#318](https://github.com/kong109/pstack-multiharness/issues/318), [#319](https://github.com/kong109/pstack-multiharness/issues/319), [#324](https://github.com/kong109/pstack-multiharness/issues/324), [#325](https://github.com/kong109/pstack-multiharness/issues/325), [#326](https://github.com/kong109/pstack-multiharness/issues/326), [#336](https://github.com/kong109/pstack-multiharness/issues/336), [#337](https://github.com/kong109/pstack-multiharness/issues/337), [#345](https://github.com/kong109/pstack-multiharness/issues/345), [#356](https://github.com/kong109/pstack-multiharness/issues/356), and [#361](https://github.com/kong109/pstack-multiharness/issues/361) (via [#364](https://github.com/kong109/pstack-multiharness/pull/364)) landed on `main`.

## Summary

- **Binary under test:** `plugins/pstack/skills/lane/scripts/lane.mjs` from this unit checkout on each host (no installed `lane` on `PATH`).
- **Parity comparison:** Direct Workrex comparison (`bun tools/lane-parity.mjs --prefix 338 --mux rex`) on the controller, the Linux host, and the macOS host (both local and remote `{host}` runs). Because Workrex has no Windows build, local and remote `{host}` cases on the Windows host compare against fresh Linux host Workrex baselines (`--baseline`).
- **Local parity on POSIX hosts (129 cases):** Identical results on the controller, the Linux host, and the macOS host: 124 `same`, 4 expected Workrex differences (`config-path-stdout`, `config-reference-stdout`, `status json empty repository`, `status unknown target json exits 1`), 1 `lane only` (`reap-agents-force-lane-only`), and 0 `differs`. The [#338](https://github.com/kong109/pstack-multiharness/issues/338) rerun re-verified `list-json`, `list-filter-handle`, and `list-filter-branch` on all three POSIX hosts after [#319](https://github.com/kong109/pstack-multiharness/issues/319); all returned `same`.
- **Local parity on the Windows host (129 cases):** Unblocked by [#318](https://github.com/kong109/pstack-multiharness/issues/318) and [#356](https://github.com/kong109/pstack-multiharness/issues/356). Full 129-case run against the Linux host Workrex baseline returned 123 `same` (after [#368](https://github.com/kong109/pstack-multiharness/issues/368) normalized Windows symlink target separators in `tools/lane-parity/normalize.mjs` and re-verified `sync-files-all-headless-worktree` against a fresh controller Rex baseline with `--prefix 368s`), 4 expected Workrex differences (`config-path-stdout`, `config-reference-stdout`, `status json empty repository`, `status unknown target json exits 1`), 1 `lane only` (`reap-agents-force-lane-only`), and 1 documented Windows difference with no open issue (`rename-with-live-session`).
- **Remote `{host}` parity (21 cases):** Refreshed in [#373](https://github.com/kong109/pstack-multiharness/issues/373) after fixing the six remote cases that previously stopped at refused `--headless --remote` setup and adding `add-refuse-headless-remote` (replacing `send-remote-headless-no-agent` with `send-remote-live-agent` because neither tool creates a headless remote lane), re-verified for `send-remote-live-agent` on the macOS host in [#389](https://github.com/kong109/pstack-multiharness/issues/389) after [#380](https://github.com/kong109/pstack-multiharness/issues/380) (via [#388](https://github.com/kong109/pstack-multiharness/pull/388)) landed on `main`, and expanded in [#395](https://github.com/kong109/pstack-multiharness/issues/395) with `rebase-remote-pushed` (run-owned base branch pushed to `origin` before `rebase`). Identical results across the Linux host, the macOS host, and the Windows host: 16 `same`, 4 expected Workrex differences (`add-remote-basic`, `rebase-remote-host`, `shell-remote-lane`, `shell-remote-lane-host-flag`), 1 `lane only` (`remote-gc-applied-host`), and 0 `differs`. On the Windows host, `merge-remote-basic` returned `same` with `--tool-timeout-ms 360000`, and `rebase-remote-pushed`, `remove-remote-lane`, and `remove-remote-keep-branch` returned `same` with `--tool-timeout-ms 180000`.
- **Driver fixes in `plugins/pstack/skills/lane/scripts/lib/drivers/rex.mjs`:**
  1. Cache the resolved working Rex session ID per host in `exec()` for non-label discovery paths, invalidating and retrying once only on `isNotFoundError` when no `block_id` was created, to eliminate a redundant `rex ls --json` round trip on every remote `exec()` call without leaking blocks or bypassing label-based `defaultSession` resolution.
  2. Handle zero-session Rex servers in `put()` and `exec()`: label temporary sessions `lane-tmp-*`, track them per host, exclude them from `workingSessionCache` and session discovery so overlapping callers never borrow or cache a sibling's temporary session, reuse `put()`'s own temporary session for missing-parent-directory creation, invalidate stale cache entries on capture `not found`, and kill each temporary session in `finally`. Also keep `defaultSleep` timers referenced in both `rex.mjs` and `herdr.mjs`, guard unsettled `main` exits in `lane.mjs`, and treat already-gone run-created sessions as closed during Rex parity cleanup ([#369](https://github.com/kong109/pstack-multiharness/issues/369)).
- **Documented Windows differences (no open issue):**
  - `rename-with-live-session`: on Windows, `lane rename` refuses up front when a live session or extra window holds the worktree open and names `lane close <name>` (Windows locks a directory that is a live process's working directory).
- **Open issues:** None.
- **Cleanup verification:** Verified zero leftover `395-*`, `389-*`, `373-*`, `338-*`, `probe-338-*`, `wr-338-*`, or conformance Rex sessions, worktrees, temporary directories, or scratch repository branches on the controller, the Linux host, the macOS host, and the Windows host.

## Conformance suite

Run with `bun test tests/lane-driver-rex.test.mjs` against each host's local Rex server (refreshed on the controller and the Windows host at the post-fix head in [#338](https://github.com/kong109/pstack-multiharness/issues/338)):

| Suite | the controller | the Linux host | the macOS host | the Windows host |
| --- | --- | --- | --- | --- |
| Unit + fake-transport tests | 64 pass, 0 fail | 56 pass, 0 fail (initial unit 30 run) | 56 pass, 0 fail (initial unit 30 run) | 64 pass, 0 fail |
| Real-Rex `conformance()` + `parentSession` tests | 2 pass, 0 fail (23/23 conformance cases) | 2 pass, 0 fail (23/23 conformance cases) | 2 pass, 0 fail (23/23 conformance cases) | 2 pass, 0 fail (23/23 conformance cases) |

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

Unaffected POSIX rows are carried forward from the initial unit 30 (`--prefix 86`) run. In [#338](https://github.com/kong109/pstack-multiharness/issues/338), `list-json`, `list-filter-handle`, and `list-filter-branch` were freshly rerun on the controller, the Linux host, and the macOS host via `bun tools/lane-parity.mjs --prefix 338 --mux rex`, and all 129 local cases were run on the Windows host via `bun tools/lane-parity.mjs --prefix 338 --mux rex --baseline <linux-local-baseline>`:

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
| `config-path-stdout` | differs (expected Workrex difference: stdout: lane stores user config under lane/config.yaml instead of workrex/config.yaml) | differs (expected Workrex difference: stdout: lane stores user config under lane/config.yaml instead of workrex/config.yaml) | differs (expected Workrex difference: stdout: lane stores user config under lane/config.yaml instead of workrex/config.yaml) | differs (expected Workrex difference: stdout: lane stores user config under lane/config.yaml instead of workrex/config.yaml) |
| `config-reference-exit` | same | same | same | same |
| `config-reference-stdout` | differs (expected Workrex difference: stdout: lane prints the .lane.yaml reference without dropped Workrex keys) | differs (expected Workrex difference: stdout: lane prints the .lane.yaml reference without dropped Workrex keys) | differs (expected Workrex difference: stdout: lane prints the .lane.yaml reference without dropped Workrex keys) | differs (expected Workrex difference: stdout: lane prints the .lane.yaml reference without dropped Workrex keys) |
| `init-creates-starter-config` | same | same | same | same |
| `init-refuses-existing-config` | same | same | same | same |
| `list-main-only-text` | same | same | same | same |
| `list-main-only-json` | same | same | same | same |
| `list-main-only-ls-alias` | same | same | same | same |
| `list-main-only-no-match` | same | same | same | same |
| `list-main-only-no-match-json` | same | same | same | same |
| `list-basic-text` | same | same | same | same |
| `list-json` | same | same | same | same |
| `list-ls-alias` | same | same | same | same |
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
| `open-headless-worktree` | same | same | same | same |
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
| `rename-with-live-session` | same | same | same | differs (documented Windows difference: `lane rename` refuses up front when a live session or extra window holds the worktree open and names `lane close <name>`, because Windows locks a directory that is a live process's working directory) |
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
| `status json empty repository` | differs (expected Workrex difference: json: lane includes unreachable array instead of Workrex hook-file diagnostics) | differs (expected Workrex difference: json: lane includes unreachable array instead of Workrex hook-file diagnostics) | differs (expected Workrex difference: json: lane includes unreachable array instead of Workrex hook-file diagnostics) | differs (expected Workrex difference: json: lane includes unreachable array instead of Workrex hook-file diagnostics) |
| `status all empty repository` | same | same | same | same |
| `status git empty repository` | same | same | same | same |
| `status unknown target exits 1` | same | same | same | same |
| `status unknown target json exits 1` | differs (expected Workrex difference: json: lane includes unreachable array instead of Workrex hook-file diagnostics) | differs (expected Workrex difference: json: lane includes unreachable array instead of Workrex hook-file diagnostics) | differs (expected Workrex difference: json: lane includes unreachable array instead of Workrex hook-file diagnostics) | differs (expected Workrex difference: json: lane includes unreachable array instead of Workrex hook-file diagnostics) |
| `status all with positional target exits 2` | same | same | same | same |
| `sync-files-main-worktree-refused` | same | same | same | same |
| `sync-files-all-no-worktrees` | same | same | same | same |
| `sync-files-all-headless-worktree` | same | same | same | same |
| `wait-unknown-target` | same | same | same | same |
| `wait-timeout-local` | same | same | same | same |
| `wait-any-timeout-local` | same | same | same | same |
| `wait-status-working-timeout-local` | same | same | same | same |

## Remote `{host}` parity cases (21 cases)

Unaffected POSIX remote rows are carried forward from the initial unit 30 (`--prefix 86`) and [#369](https://github.com/kong109/pstack-multiharness/issues/369) runs. In [#373](https://github.com/kong109/pstack-multiharness/issues/373), the six fixed remote cases (`merge-remote-basic`, `path-remote-refusal`, `rebase-remote-host`, `rename-remote-refusal`, `run-refuses-remote-lane`, `send-remote-live-agent`) and the new `add-refuse-headless-remote` case were freshly rerun through both tools on the Linux host and the macOS host (`bun tools/lane-parity.mjs --prefix 373-* --mux rex --host <host>`) and against a fresh Linux host Workrex baseline on the Windows host (`--baseline`, with `--tool-timeout-ms 360000` for `merge-remote-basic`). In [#389](https://github.com/kong109/pstack-multiharness/issues/389), `send-remote-live-agent` was freshly rerun on the macOS host (`bun tools/lane-parity.mjs --prefix 389 --mux rex --host <macos-host> --filter send-remote-live-agent`) after [#380](https://github.com/kong109/pstack-multiharness/issues/380) and returned `same`. In [#395](https://github.com/kong109/pstack-multiharness/issues/395), the new `rebase-remote-pushed` case ran through both tools on the Linux host and the macOS host and against the Linux host Workrex baseline on the Windows host (`--tool-timeout-ms 180000`), returning `same` on all three hosts:

| Case | the controller | the Linux host | the macOS host | the Windows host |
| --- | --- | --- | --- | --- |
| `add-remote-basic` | not possible (the controller is local) | differs (expected Workrex difference: `session`: `lane` runs no node program on the host, so it names the session `wr-<name>` with `kind: "session"` as it does for a local lane, where Workrex uses its node's execution label and puts the name on the window) | differs (expected Workrex difference: `session`: `lane` runs no node program on the host, so it names the session `wr-<name>` with `kind: "session"` as it does for a local lane, where Workrex uses its node's execution label and puts the name on the window) | differs (expected Workrex difference: `session`: `lane` runs no node program on the host, so it names the session `wr-<name>` with `kind: "session"` as it does for a local lane, where Workrex uses its node's execution label and puts the name on the window) |
| `add-refuse-headless-remote` | not possible (the controller is local) | same | same | same |
| `close-remote-refused` | not possible (the controller is local) | same | same | same |
| `list-remote-host` | not possible (the controller is local) | same | same | same |
| `merge-remote-basic` | not possible (the controller is local) | same | same | same (with `--tool-timeout-ms 360000`) |
| `open-remote-new-refused` | not possible (the controller is local) | same | same | same |
| `path-remote-refusal` | not possible (the controller is local) | same | same | same |
| `rebase-remote-host` | not possible (the controller is local) | differs (expected Workrex difference: `exit`: Decision 0002: lane requires base pushed to origin and fetches on host instead of Workrex SSH push and node REBASE RPC) | differs (expected Workrex difference: `exit`: Decision 0002: lane requires base pushed to origin and fetches on host instead of Workrex SSH push and node REBASE RPC) | differs (expected Workrex difference: `exit`: Decision 0002: lane requires base pushed to origin and fetches on host instead of Workrex SSH push and node REBASE RPC) |
| `rebase-remote-pushed` | not possible (the controller is local) | same | same | same (with `--tool-timeout-ms 180000`) |
| `remote-doctor-host` | not possible (the controller is local) | same | same | same |
| `remote-gc-dry-run-host` | not possible (the controller is local) | same | same | same |
| `remote-gc-applied-host` | not possible (the controller is local) | lane only (never runs through Workrex; applied `remote gc` is prohibited against real hosts) | lane only (never runs through Workrex; applied `remote gc` is prohibited against real hosts) | lane only (never runs through Workrex; applied `remote gc` is prohibited against real hosts) |
| `remove-remote-lane` | not possible (the controller is local) | same | same | same (with `--tool-timeout-ms 180000`) |
| `remove-remote-keep-branch` | not possible (the controller is local) | same | same | same (with `--tool-timeout-ms 180000`) |
| `rename-remote-refusal` | not possible (the controller is local) | same | same | same |
| `run-refuses-remote-lane` | not possible (the controller is local) | same | same | same |
| `send-remote-live-agent` | not possible (the controller is local) | same | same | same |
| `shell-remote-lane` | not possible (the controller is local) | differs (expected Workrex difference: exit: workrex checks stdin is a tty before opening a remote shell; lane opens the remote shell session directly through the multiplexer driver) | differs (expected Workrex difference: exit: workrex checks stdin is a tty before opening a remote shell; lane opens the remote shell session directly through the multiplexer driver) | differs (expected Workrex difference: exit: workrex checks stdin is a tty before opening a remote shell; lane opens the remote shell session directly through the multiplexer driver) |
| `shell-remote-lane-host-flag` | not possible (the controller is local) | differs (expected Workrex difference: exit: workrex checks stdin is a tty before opening a remote shell; lane accepts --host as a no-op and opens the remote shell session directly through the multiplexer driver) | differs (expected Workrex difference: exit: workrex checks stdin is a tty before opening a remote shell; lane accepts --host as a no-op and opens the remote shell session directly through the multiplexer driver) | differs (expected Workrex difference: exit: workrex checks stdin is a tty before opening a remote shell; lane accepts --host as a no-op and opens the remote shell session directly through the multiplexer driver) |
| `status remote lane on host` | not possible (the controller is local) | same | same | same |
| `wait-remote-timeout` | not possible (the controller is local) | same | same | same |
