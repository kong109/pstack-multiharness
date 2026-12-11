# Audit C: the driver contract and the Lane record over a lane's life

This audit compared the plan at commit `4cc5365` with Workrex at `v0.1.284-rex.2`. Its line numbers are that commit's. The plan has since taken each fix. Where an entry and the plan differ, the plan is current. Entries marked `unit-local` are for the unit that builds the code: its parity file settles them.

Scope: create, find, list, open, close, rename, merge, remove, resurrect, locally and on another host. Plan at commit 4cc5365 (`docs/lanes/plan.md`); issues U01, U08, U12-U14, U16-U21, U26, U28, U29, U38, U43, U44; Workrex at v0.1.284-rex.2. Findings already in reviews r6 and r7 are not repeated.

Classes: `shared shape` means a type or library signature that more than one unit builds against has to change. `wrong rule` means a plan or issue sentence says Workrex does something it does not. `unit-local` means one unit can close the gap on its own without changing a shared shape.

---

## Shared shape

### S1. `Lane` cannot carry the per-worktree metadata that Workrex commands read back

- Plan: `docs/lanes/plan.md` lines 74-86 (`type Lane`). U16 (`add`), U18 (`open`, `resurrect`), U17 (`close`).
- Source:
  - `src/workflow/create.rs` 566-640 and 823: these write `workrex.worktree.<handle>.{mode, attachment, target-window, target-session, window-session, window-token}` under `GitConfigLock`.
  - `src/git/worktree.rs` 10-22: `WorktreeAttachment {Headless, Multiplexer, Legacy, Unknown}`. `manages_mux()` is true for Multiplexer and Legacy.
  - `src/git/worktree.rs` 504-521: `get_worktree_mode` falls back to Window.
  - `src/workflow/remove.rs`, `if attachment.manages_mux() { cleanup::navigate_to_target_and_close(...) }`.
- What the source does:
  - `open` picks the mode in this order: the CLI override, then the stored `mode`, then config.
  - `close` refuses a headless worktree: "has no workrex-managed multiplexer target".
  - `list --json` reports `mode`.
  - Cleanup uses `target-window`, `window-session` and `window-token` to find the windows to kill.
  - `add --headless` writes `attachment=headless`, so that worktree never gets a session.
  - `open --target-name` and `--parent-session` persist the window name and parent session that later opens and teardown reuse.
- Effect on the plan:
  - With only `session: string | null`, a headless lane looks like one that was "closed on purpose".
  - A lane opened as a session reopens as a window.
  - A custom target name is lost after the first open.
- Smallest change:
  ```ts
  type Lane = {
    // ...existing fields
    mode: "window" | "session";        // what `open` used; `open` without --mode reuses it
    headless: boolean;                 // made with `add --headless`; `close` and `open` treat it as having no managed session
    target: string | null;             // the window or session name when it is not sessionName(handle)
    parentSession: string | null;      // `--parent-session`
  };
  ```

### S2. `Lane.session` holds one reference, but a lane can own several windows

- Plan: `docs/lanes/plan.md` line 83 (`session: string | null`) and line 219 ("A lane has one agent, and its session reference points at that agent's pane").
- Source:
  - `src/workflow/open.rs`: `open --new` makes another window named `{handle}-N`, owned through `window-token`. A primary window is kept.
  - `src/workflow/cleanup.rs` 763-795: `find_matching_window_targets` kills every `{prefix}{handle}` and `{prefix}{handle}-N` window, and `"cleanup:killed all matching windows"`.
  - `src/workflow/cleanup.rs` 656-685: when running inside one of them, it kills the other duplicates and defers its own.
  - `src/workflow/rename.rs`: renames every matching window ("Renamed N Rex target(s)").
- What the source does: teardown and rename act on every owned window. `close <name>` closes the primary one.
- Effect on the plan: windows from `open --new` that `lane` cannot see outlive `remove` and keep the old name after `rename`.
- Smallest change, either of:
  - `sessions: string[]` (the first entry is the agent's), with `removeLane` and `rename` iterating over it; or
  - a plan sentence: "`lane open` has no `--new`; a lane has exactly one window." Then list `open --new` as dropped in the carried-command table.

### S3. Commands act on any git worktree; `findLane` and `removeLane` accept only a Lane

- Plan:
  - `docs/lanes/plan.md` line 215 (`findLane` "turns a name into a Lane") and line 395 (`removeLane(context, lane: Lane, ...)`).
  - Line 597: the clean-up pass "takes a worktree down with the routine `lane remove` uses, so `pre_remove` hooks run".
  - U28 line 28: "A worktree with no Lane record is not a lane: remove it with `worktreeRemove` and `branchDelete`".
- Source:
  - `src/git/worktree.rs` 306-321: `find_worktree_in` searches every git worktree.
  - `src/command/remove.rs` 193, 285, 555: `remove --gone` and `--all` call `remove_worktree(&handle, true, keep_branch)` for every worktree, whether or not it has metadata.
  - `src/workflow/remove.rs` 14-21: `fallback_worktree_path` even removes an unregistered directory.
  - `path`, `open`, `close`, `merge`, `rebase` and `rename` all resolve through `find_worktree`.
- What the source does: Workrex has no notion of a "record". Every command works on a worktree made by hand or by `git worktree add`, and `remove` runs `pre_remove` hooks for it.
- Effect on the plan:
  - Every carried command refuses a worktree that has no `lane.json`. Before the one-time migration, that included existing Workrex worktrees. It also covers hand-made worktrees.
  - U28 removes a record-less worktree without hooks, which contradicts plan line 597.
- Smallest change:
  ```ts
  type Target = { lane: Lane | null; worktree: string; branch: string | null; host: string };
  findTarget(context: Context, name: string | null): Promise<Target>;   // findLane stays for commands that need a record
  removeLane(context: Context, target: Target, opts: RemoveOpts): Promise<void>;
  ```
  Plus a plan sentence: "`remove`, `path`, `open`, `merge`, `rebase` and `rename` accept a worktree with no Lane record, as Workrex does; `open` and `rename` write one." Delete the `worktreeRemove`/`branchDelete` sentence from U28.

### S4. `findLane` does not resolve a branch name or a cwd under `__worktrees`

- Plan: `docs/lanes/plan.md` line 215: "A name is a handle, `project:handle`, or a session reference. No name means the lane whose worktree holds `context.cwd`."
- Source:
  - `src/git/worktree.rs` 306-321: `find_worktree_in(name)` tries `listing.by_handle(name)` and then matches the **branch name**. A lane's handle beats the main worktree's name.
  - `src/command/mod.rs` 88-120: `resolve_name` falls back to `resolve_name_from_path`, which takes the path component under the nearest `*__worktrees` directory and otherwise the cwd basename.
  - `src/remote/cache.rs` 467-480: `find_here` matches handle before branch.
- What the source does: every one of `remove`, `merge`, `path`, `rebase`, `open` and `close` accepts a branch name such as `feature/foo` when the handle is `feature-foo`.
- Smallest change, a plan sentence for line 215: "A name is a handle, a branch, `project:handle`, or a session reference; a handle match wins over a branch match."

### S5. `Lane` has no homecoming stage, so a remote merge or pull cannot converge

- Plan: `docs/lanes/plan.md` line 225 (`bringHome`), lines 74-86 (`Lane`). U20 (`merge`), U26 (`remote pull`).
- Source:
  - `src/remote/cache.rs` 49-75: `enum Homecoming { Hydrating, Conflicted, Merged, Pulled }`, each with a snapshot and `created_branch`. `cleanup_pending()` is true for Merged and Pulled.
  - `src/remote/homecoming.rs` 61-245 (`merge`) and 246+ (`pull`) checkpoint each stage.
  - `src/remote/homecoming.rs` 338-352 (`rebase`): "'{h}' is already merged; `workrex merge {h}` finishes removing its remote workspace" and "'{h}' is being merged or pulled; ...".
  - `src/command/list.rs` 177-200: place labels "merged, cleanup pending", "pulled, cleanup pending", "merge in progress".
- What the source does:
  - A merge that stops partway, on a conflict or a lost connection, resumes on the next run instead of merging twice.
  - `remove`, `rebase` and `pull` refuse while a stage is in progress.
- Smallest change:
  ```ts
  type Lane = {
    // ...
    homecoming: null | { stage: "hydrating" | "conflicted" | "merged" | "pulled"; head: string; createdBranch: boolean };
  };
  ```
  Plus a plan sentence: "`merge` and `remote pull` of a lane on another host write `homecoming` before each step and resume from it; `remove`, `rebase` and `pull` refuse while it names hydrating or conflicted."

### S6. `remote pull` makes a second lane with the same handle and branch

- Plan: line 222 ("A handle and a branch are unique per project across hosts. `add` and `rename` call `assertFree`"), line 215 (`ambiguous`). U26.
- Source: `src/remote/cache.rs` 467-480: `find_here` filters out `Homecoming::Pulled` records, with the comment "A pulled workspace's handle belongs to its local worktree".
- What the source does: after a pull, the local worktree owns the name and the remote record stays only until cleanup.
- Effect on the plan: once the local copy exists, `findLane(handle)` sees two lanes and throws `ambiguous`, and `assertFree` would have refused the pull.
- Smallest change, a plan sentence: "`remote pull` writes the local Lane, then marks the remote record `homecoming.stage = "pulled"`; `findLane`, `allLanes` and `assertFree` skip a pulled record."

### S7. Merging a remote lane needs a local worktree, and two units would each build one

- Plan: line 225: "`bringHome` ... pushes the lane's branch from its host and fetches it here ... `merge` of a lane on another host and `remote pull` both use it." Signature at line 347.
- Source:
  - `src/remote/homecoming.rs` 122-129 and 576-702: `hydrate` creates a LOCAL worktree at `record.local_path`, then `provision_copy` runs files and `post_create` on it ("Failed to set up hydrated worktree (files and post_create; no pane commands)").
  - Merge then runs the ordinary local `workflow::merge` on that copy (line 184). A conflict keeps the copy for the user to resolve.
  - `pull` uses the same `hydrate` and `provision_copy` (279-281).
- What the source does: fetching is not enough. Merge resolves conflicts in, and runs hooks against, a real local worktree.
- Effect on the plan: U20 and U26 (both stage C) would each write "make a local worktree from a fetched branch, sync files, run post_create".
- Smallest change:
  ```ts
  // git.mjs or session.mjs, owned by unit 10 or 41
  hydrateLane(context: Context, lane: Lane, opts: { hooks: boolean }): Promise<{ worktree: string; created: boolean }>;
  ```

### S8. `removeLane`'s `force` and `forceBranch` do not map to anything Workrex does

- Plan: line 395 (`opts: { hooks; force; keepBranch; forceBranch }`); lines 342-343 (`worktreeRemove ... no --force unless force`, `branchDelete ... -d, or -D when force`). U43 line 27. U17 line 30.
- Source:
  - `src/workflow/cleanup.rs` 380-440, `perform_destructive_cleanup`, in this order:
    1. `agent_trust::forget_local`;
    2. delete `<admin>/locked`;
    3. rename the tree to `.workrex_trash_*` (342);
    4. `git::prune_worktrees_in` (420);
    5. `delete_branch_in(branch, force)` (428);
    6. `remove_worktree_meta_at` (431);
    7. delete the trash.
  - `src/git/branch.rs` 218-230: `force` selects `-D`, otherwise `-d`.
  - `src/command/remove.rs` 193, 285, 555 call it with `force=true` after their own checks.
  - `src/workflow/merge.rs` 360 uses `force: true`.
- What the source does:
  - `CleanupOptions.force` means "delete the branch with `-D`", and every caller passes true.
  - The only thing `remove --force` changes is skipping the uncommitted-changes check and the unmerged prompt.
  - `git worktree remove` never runs.
- Effect on the plan: U17, U20 and U28 each have to guess the flags. A plain `lane remove` with `-d` refuses every squash-merged branch that Workrex removes today.
- Smallest change:
  ```ts
  type RemoveOpts = {
    hooks: boolean;
    keepBranch: boolean;
    checked: boolean;   // the caller already ran its own safety checks; delete the branch with -D, as Workrex does
  };
  // `remove` and `merge` pass checked: true after their checks; the clean-up pass passes checked: false (-d, then -D only for a confirmed squash merge)
  ```

### S9. The driver contract cannot express merge's "go to the target, then close the lane"

- Plan: lines 139-141 (`focus(session)`, `close(session)`); line 228 ("`OpenOpts.focus` and `driver.focus` are the only ways the view moves").
- Source: `src/workflow/cleanup.rs` 979-1100, `navigate_to_target_and_close(mux, prefix, target_window_name, source_handle, ...)`.
  - It looks up the window or session named after the merge target, which is often the main branch's window and not a lane.
  - When the source is the active view, it emits `sleep {300ms}; select-target; close-source` (`WINDOW_CLOSE_DELAY_MS = 300`, line 19).
  - With no target in session mode, it falls back to `shell_switch_to_last_session_cmd` or `default_session`.
- Effect on the plan: `driver.focus` takes a lane's session reference, and the main worktree has no Lane and no reference. U20 cannot move the view to `main`.
- Smallest change:
  ```ts
  interface LaneDriver {
    // ...
    /** The session reference for a window or session the multiplexer has under this name; null when none. */
    find(host: string | null, name: string): Promise<string | null>;
  }
  ```
  Plus a plan sentence: "`merge`, after it removes the lane, focuses `driver.find(null, sessionName(target))` when that exists."

### S10. `keepBranch` for a lane on another host

- Plan: line 395 (`keepBranch`), U17 (`remove -k`), U43 line 27 ("`keepBranch` leaves the branch").
- Source: `src/remote/lifecycle.rs` 905 and 1003-1040: `keep_branch_locally(record, head)` creates the branch on the laptop, fast-forwards it, or refuses when it has diverged, before the remote workspace is removed.
- What the source does: `remove -k` of a remote workspace keeps the branch on the laptop, because the host's clone is going away.
- Smallest change, a plan sentence for line 226: "For a lane on another host, `keepBranch` first brings the branch home with `bringHome` and refuses when the local branch has diverged."

### S11. Resurrect needs to know whether the multiplexer restarted; the contract cannot tell

- Plan: line 218 ("`resurrect` reopens only a lane whose record still names a session that `driver.alive` reports dead"); lines 136-137 (`alive(session)`).
- Source: `src/state/store.rs` 1520-1600. During reconcile:
  - `previous_server` is computed per pane;
  - a pane that is gone, or whose command changed, within the same server lifecycle has its state deleted;
  - the state is kept only `if previous_server`.
- What the source does: only agents lost to a server restart remain as candidates.
- Effect on the plan: `alive` is false both after a restart and after the user closes the window by hand. With no boot identity, `resurrect` reopens windows the user closed on purpose without `lane close`. That is the r-series gap, seen from the shape side; see W2 for the rule.
- Smallest change:
  ```ts
  interface LaneDriver {
    // ...
    /** An id that changes when the multiplexer's server restarts on that host; null when the driver cannot tell. */
    epoch(host: string | null): Promise<string | null>;
  }
  // Lane gains `epoch: string | null`, written by `open`; resurrect requires lane.epoch !== current epoch
  ```

---

## Wrong rule

### W1. `rename` does not rename the branch unless asked

- Issue: U19 line 36: "`rename` moves the worktree and the branch ... The new names come from the naming functions in `lanes.mjs`."
- Source:
  - `src/cli.rs`, rename arm: `names` (1 or 2), `-b/--branch`.
  - `src/workflow/rename.rs`:
    - 55-58: "Nothing to rename: new name '{}' matches current handle";
    - 63: detached HEAD with `-b` errors;
    - 74: `let new_path = parent.join(&new_handle);`;
    - 76: `let new_branch = if rename_branch { ... }`, so the new branch is the new handle;
    - 173-176: `git::rename_branch` only when `new_branch` is set.
  - The new handle is `naming::derive_handle(branch, Some(new_name), config)` (`src/naming.rs` 13-33), which slugifies and ignores `worktree_prefix`.
- What the source does:
  - The branch keeps its name unless `-b` is passed.
  - The worktree stays in the same parent directory; it is not placed by `worktreePath`.
  - The command refuses the main worktree.
  - It also migrates `workrex.worktree.<old>.*` keys and agent state files.
- Smallest change to U19: "`rename <old> <new>` renames the worktree directory in place (same parent, new handle) and the session; `-b` also renames the branch to the new handle. Before it changes anything it calls `assertFree` for the new handle, and for the new branch only with `-b`."

### W2. `resurrect` restores only what a server restart lost, in the current project only

- Plan line 218 and U18 line 36: resurrect "reopens each whose record still names a session that `driver.alive` reports dead". U18 also says it "takes its lanes from `allLanes`".
- Source:
  - `src/state/store.rs` 1527-1600: state survives only when `previous_server`.
  - `src/workflow/resurrect.rs` 80-82, 168, 246: candidates come from `git::list_worktrees()` of the cwd's repository. Remote records are kept only when `canon_or_self(&record.project_root) == canon_main`.
  - `src/command/resurrect.rs` 141: `resume_mode: ResumeMode::Continue` with the recorded agent, `focus: false`, no hooks and no file ops.
  - Output includes "skipping (main worktree)", "skipping (agents exited; `workrex open` starts them)" and "({n} unmatched state file(s) ignored)".
- What the source does: it is scoped to one project, it resumes the agent's conversation, and it does not focus.
- Effect on the plan: `allLanes` across every project brings back every lane on the machine, focusing each one under line 228 ("`add`, `open`, and `resurrect` bring the new window to the front").
- Smallest change, plan sentences:
  - "`resurrect` takes the current project's lanes, reopens each with the agent's continue argument, and never focuses."
  - Remove `resurrect` from line 228's list.
  - The restart test is S11.

### W3. The clean-up pass's `git worktree remove` and U43's `force` are not "as Workrex does"

- Plan line 597: "It uses `git worktree remove` without `--force`, so git refuses a tree the checks missed." U43 line 27: "`force` alone passes `--force` to `git worktree remove`." U28 line 32.
- Source: `src/workflow/cleanup.rs` 380-440. Workrex renames the tree to `.workrex_trash_*`, runs `git worktree prune`, and then deletes the trash. There is no `git worktree remove` anywhere in teardown.
- What the source does: the rename-then-prune design is why Workrex can remove a tree that a shell or a hook child still holds open. That includes a tree containing a nested `.git` or ignored build output, which `git worktree remove` refuses without `--force`.
- Effect on the plan: a lane whose tree holds an ignored `target/` is removable by Workrex but refused by `lane remove` unless forced. The "git refuses what the checks missed" safety is a new rule, not a parity one.
- Smallest change: keep `git worktree remove` for the clean-up pass only, and say so. For `removeLane`, add the sentence: "`removeLane` removes the tree the way Workrex does (rename aside, `git worktree prune`, delete) after the caller's checks; it never calls `git worktree remove`." Drop "`force` alone passes `--force`" from U43.

### W4. `close` of a lane on another host refuses in Workrex

- Plan line 218: "`close` and a teardown write `session: null`". U17 line 5. U43 line 28.
- Source: `src/remote/lifecycle.rs` 702-709:
  ```rust
  bail!("Remote workspace '{}' runs in Rex; select another Rex session to leave its agent running, \
         or run `{BIN} remove {}` to end it", ...)
  ```
  `src/command/close.rs` also bails inside a remote session.
- Smallest change, either:
  - a U17 sentence: "`close` refuses a lane on another host with Workrex's message"; or
  - list remote `close` as new behavior in the plan's "New" paragraph (line 41), so the parity check does not flag it.

### W5. Teardown closes the session before `pre_remove` hooks, not after

- Issue: U43 line 26: "takes a lane down in Workrex's order: `pre_remove` hooks through `runHooks`, the session through the lane's driver, the folder-trust mark ...".
- Source:
  - `src/workflow/cleanup.rs` 803: `// Targets close before hooks so hook subprocesses cannot keep them alive.`, followed by `prepare_destructive_cleanup` (94-130), which runs `run_pre_remove_hooks` and then `cleanup_prompt_files`.
  - In the inside-target path (656-720), the duplicate windows are killed first, the hooks run, and the current target closes last through the deferred worker.
- What the source does: outside the target, the order is session, hooks, then trust, `locked`, quarantine, prune, branch, metadata. The prompt files `workrex-prompt-<branch>*.md` are deleted right after the hooks.
- Smallest change to U43: "in Workrex's order: the session (all but the caller's own when `isCurrent`), `pre_remove` hooks, the brief files under `.lane/`, the folder-trust mark, the worktree, the branch, the pointer."

### W6. Removal's unmerged check is against the branch's base, not the default branch

- Plan:
  - line 344 (`isMerged(io, repo, { branch, into })`);
  - line 81 (`base: string; // the ref the branch was cut from, such as origin/main`);
  - U17 line 30 ("refuses what Workrex refuses (unmerged work ...)").
- Source:
  - `src/command/remove.rs`: the unmerged check uses `git::get_branch_base_in(branch)` (`branch.<b>.workrex-base`) when that branch exists, else the main branch. It prompts y/N when `confirm_unmerged_removal` (default true), and is skipped by `--force`.
  - `src/command/rebase.rs` 26-29 and `src/workflow/merge.rs` use the same key, and only when `local_branch_exists_in(&base)`.
  - `src/workflow/create.rs` 433-441 and 538-539: the stored value is the creation ref. For a PR checkout it is the PR's target. For `add` with no `--base` it is the **current branch**, not `origin/main`.
  - For a remote workspace, `src/remote/cache.rs` `base_branch()` uses `base_label` when it is a local branch, then the stored base, then the default branch.
- What the source does: Workrex removes without asking a lane cut from `feature-x` whose work is in `feature-x`. Measuring against `origin/main` would prompt for it.
- Smallest change, a plan sentence: "`Lane.base` is the ref `add` started from (the current branch when no `--base`; a PR's target for `--pr`). `remove`, `merge` and `rebase` use it when it names an existing local branch and the default branch otherwise."

---

## Unit-local

### L1. `list` shows every worktree, not every lane (U21)

- `src/workflow/list.rs` 230-241: `is_main`.
- Rows include the main worktree and worktrees with no metadata. Columns: PROJECT, BRANCH, AGE, PR, AGENT, MUX, UNMERGED, PATH.
- PROJECT and JSON `project` are the main worktree's directory name, not `owner/name`.
- JSON fields: `project`, `project_path`, `handle`, `branch`, `path`, `is_main`, `mode`, `has_uncommitted_changes`, `is_open`, `agent_statuses` (a list), `created_at` (the directory's birth time) and `remote`.
- `listLanes` already returns `lane: null` rows, so U21 can carry this. It needs the directory name (derivable from `repoRoot`) and `is_main`.

### L2. `list` fetches PRs in one batch (U21, U44)

- `src/workflow/list.rs` 110: `github::list_prs_in(repo)`, one `gh pr list` per repository.
- `github.mjs` has only `prForBranch` and `prByNumber`. Per-branch calls make `list` N times slower.
- Change: U44 adds `listPrs(io, { cwd }): Promise<Pr[]>`. Only U21 and U28 use it.

### L3. Remote rows in `list`

- `src/command/list.rs` 177-200: path is `remote:<host> (place)` and mode is `session`.
- `project_path` is the laptop's project root.
- The PR column is `-`.
- U21 builds the row from `Lane.host` plus the S5 stage.

### L4. Two refusal messages for another host

- `src/cli.rs` 1424-1434 (`reject_remote`) checks every name argument, including rename's NEW name. It has two messages:
  - `'{name}' is the pane of a remote agent; \`workrex {command}\` takes a local worktree or Rex block ID`;
  - `'{handle}' is a remote workspace on '{remote}'; \`workrex {command}\` does not support remote workspaces yet`.
- `requireLocal(lane, command)` produces the second. U19 also checks the new name against remote handles, which `assertFree` already does.

### L5. `remove --all`, `--gone` and the batch prompts (U17)

- `src/command/remove.rs` 150-300 and 540-560.
- `--gone` runs `fetch --prune` and picks worktrees whose upstream is gone.
- `--all` takes every non-main worktree.
- Each prints a confirmation listing and checks uncommitted changes: "Cannot remove worktrees with uncommitted changes. Use --force to override."
- Broken metadata requires `--keep-branch`.

### L6. Remote `remove` with an unreachable host (U17, U43)

- `src/remote/lifecycle.rs`, `RemovalBatch.remove`:
  - without `--force`: "Cannot reach '{r}' to remove '{h}'; nothing was removed (pass --force to forget it locally)";
  - with `--force`: drops the record, writes a tombstone under `forgotten/`, and warns that `remote gc` reclaims the host's tree.
- It refuses while a merge is in progress unless `--force`.
- `check_removable` ignores paths that the laptop's ignore rules exclude.
- `removeLane` for a host lane needs a "forget" branch that removes the pointer when the host is unreachable and `force` is set.

### L7. `open` collisions and the `-N` suffix for a name taken in another repository (U16, U18)

- `src/workflow/create.rs` 68-107, 205-213.
- When a window named after the handle exists in another repository, `add` suffixes the handle with the project slug ("exists in another repository, using '{}'") and the worktree directory follows.
- `assertFree` is per project, so it cannot see this. U16 checks `driver` names before choosing the handle.

### L8. Concurrent writes

- `src/workflow/create.rs` takes `GitConfigLock` (`.workrex.lock` in the git common dir) around metadata writes.
- `lane.json` lives per worktree, so two writers race only on the same lane (`send` writing `sentAt` while `rename` rewrites it).
- U8 can write through a temp file plus rename.

### L9. The base lives on the branch, not the worktree

- Workrex keeps it in `branch.<b>.workrex-base` (`src/workflow/create.rs` 539).
- It survives a worktree with no metadata, a `rename -b` (`rename_branch` migrates it), and the dashboard's `set_base`.
- The one-time migration (U12-U14) had to read this key into `Lane.base` without reading `workrex.worktree.*` for it.

---

## Checked and found correct

- `reject_remote` covers `rename`, `path` and `run` (plan line 224). `shell` refuses a local worktree with its own message (`src/command/shell.rs`).
- A handle and a branch are claimed across local and remote together: `cache::claimed(project_root, handle, branch)` is checked by `add`. This matches line 222.
- `isClean` returning staged, unstaged and untracked lists is enough for merge's checks: `src/workflow/merge.rs` refuses unstaged or untracked work unless `--ignore-uncommitted`, and commits staged work.
- Removing from inside the lane's own session: the plan's `_teardown` matches `_deferred-cleanup`.
  - Workrex passes device and inode identity and the admin, common and `.git` paths, waits for the source target to close (with a timeout error "Timed out waiting for source target ... to close; close it and retry removal"), and runs under `setsid` (`src/workflow/cleanup.rs` 818-960).
  - The plan is right that this is one hidden command.
- `rebase` of a remote lane rebases onto the laptop's base. Workrex pushes the laptop's `refs/heads/<base>` to the node and rebases there (`src/remote/homecoming.rs` 338-385). That is close enough to "onto the base as GitHub has it" only when the local base equals origin's; see W6 for which base.
- Worktree location: `<main-parent>/<project>__worktrees/<handle>` unless `worktree_dir` is set with a `{project}` placeholder (`src/workflow/context.rs` 68-91). That matches `worktreePath` for `add`; only `rename` departs from it (W1).
- `derive_handle`: an explicit `--name` bypasses `worktree_prefix` and the naming strategy, and every handle is slugified (`src/naming.rs` 13-38).
- Agent targeting by `project:handle` matches on the repository directory name or the parent-directory name (`src/workflow/agent_resolve.rs` 108-140). Line 215's `project:handle` must accept the directory name as well as `owner/name` to keep old selectors working. That falls under U8 and needs no shape change.
- `close` writes no state in Workrex. The plan's `session: null` on a local close is a new mark that the plan already owns, and it is consistent with S11 once an epoch exists.
