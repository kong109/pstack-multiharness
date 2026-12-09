# Parity: `lib/git.mjs` and `lib/lanes.mjs`

Source baseline is Workrex at tag `v0.1.284-rex.2`. This document specifies the behaviors, verdicts, and deliberate differences for `plugins/pstack/skills/lane/scripts/lib/git.mjs` and `plugins/pstack/skills/lane/scripts/lib/lanes.mjs`.

## Flags

These modules are libraries and parse no CLI flags directly. Commands pass resolved options and configuration values into their exported functions.

| Long | Short | Value | Default | Effect | Verdict |
|---|---|---|---|---|---|
| none | none | none | none | Library modules define no CLI flags. | carry |

## Exit codes

Library functions never print to standard error, exit the process, or return numeric exit codes. Every refusal throws a `LaneError` from `lib/errors.mjs`. `lib/cli.mjs` formats `Error: <NAME[kind]>: <message>` for agent error kinds and `Error: <message>` for plain errors, then exits with `EXIT[kind]`.

| `LaneError.kind` | Exit code | Stable name | Condition | Verdict |
|---|---|---|---|---|
| `error` | 1 | none | Git failure, invalid handle or branch name, unpushed base on remote host, dirty remote worktree, diverged or checked-out local branch, duplicate handle or branch in `assertFree`, remote refusal in `requireLocal`, or incompatible directory in `cloneIfMissing`. | carry |
| `ambiguous` | 4 | `ambiguous_target` | `findLane` or `findTarget` matches more than one lane or worktree across projects or within the same lookup tier. | carry |
| `notFound` | 5 | `agent_not_found` | `findLane` or `findTarget` finds no matching lane or worktree. | carry |
| `timeout` | 124 | `timeout` | Propagated from `Io.exec` when a subprocess exceeds `timeoutMs`. | carry |

Note that `wait` catches every `LaneError` from `findLane` and maps it to exit code 1 so `ambiguous` (4) does not collide with `wait`'s stalled code (4), matching `src/command/wait.rs:19-43`.

## Output

Neither module writes to standard output or standard error. Callers format returned values and catch thrown `LaneError` messages. Exact refusal messages carried from Workrex appear below.

### Bringing a branch home (`bringHome`)

Workrex uses two different messages for local branch conflicts when bringing a remote branch home, depending on whether the caller is hydrating a local copy (`hydrate` in `src/remote/homecoming.rs:576-664`) or keeping a branch locally during removal (`keep_branch_locally` in `src/remote/lifecycle.rs:1003-1034`). Both are preserved via the optional `mode` parameter (`"hydrate"` default, or `"keepBranch"`).

- Diverged local branch in `hydrate` mode (`src/remote/homecoming.rs:605-611`): `Local branch '<branch>' has commits that '<handle>' on '<host>' lacks; rename or delete it, then try again`
- Diverged local branch in `keepBranch` mode (`src/remote/lifecycle.rs:1021-1027`): `Local branch '<branch>' has diverged from '<handle>' on '<host>'; nothing was removed. Rename it, or pass --force to keep only the remote branch`
- Checked-out local branch in `hydrate` mode (`src/remote/homecoming.rs:614-619`, checked unconditionally whenever a local worktree has the branch checked out): `Branch '<branch>' is checked out in a local worktree; remove that worktree first`
- Checked-out local branch in `keepBranch` mode (`src/remote/lifecycle.rs:1010-1018`, checked only when the local branch is behind the host head; a local branch already at the host head is a no-op): `Branch '<branch>' is checked out locally and behind '<handle>' on '<host>'; nothing was removed`

### Refusing a lane on another host (`requireLocal` and `requireLocalRef`)

Workrex has two refusal messages in `reject_remote` (`src/cli.rs:1424-1435` and `src/remote/cache.rs:494-504`).

- Remote workspace refusal (`requireLocal(lane, command)`): `'<handle>' is a remote workspace on '<host>'; \`lane <command>\` does not support remote workspaces yet`
- Remote pane session reference refusal (`requireLocalRef(name, command)`): `'<name>' is the pane of a remote agent; \`lane <command>\` takes a local worktree or session reference`

### Other refusal messages

- Empty handle (`src/naming.rs:59`): `Handle cannot be empty`
- Path traversal in handle (`src/naming.rs:62`): `Handle cannot contain path traversal`
- Whitespace in handle (`src/naming.rs:66`): `Handle cannot contain whitespace`
- Unterminated placeholder in `worktree_dir` (`src/util.rs:196`): `worktree_dir: unterminated '{' in template '<template>'`
- Unknown placeholder in `worktree_dir` (`src/util.rs:201`): `worktree_dir: unknown placeholder '<placeholder>' in '<template>' (only '{project}' is supported)`
- Detached HEAD with no base (`src/workflow/create.rs:418`): `Cannot determine current branch (detached HEAD). Use --base to explicitly specify the starting point.`
- Missing default branch with no commits (`src/git/branch.rs:44`): `The repository has no commits yet. Make an initial commit first, or set 'main_branch' in .lane.yaml.`
- Missing default branch with commits (`src/git/branch.rs:51`): `Could not determine the default branch (e.g., 'main' or 'master'). Set 'main_branch' in .lane.yaml.`

## Effects

All host commands and file operations run through a bound `Io` passed as the first argument to `git.mjs` functions and `lanes.mjs` record functions. Neither module opens SSH connections or runs a shell.

- `writeLane(io, lane)` writes `<worktree-git-dir>/lane.json` atomically through `io.put`.
- `writeSent(io, worktree, sent)` writes `<worktree-git-dir>/sent.json` atomically through `io.put`, separate from `lane.json` (Audit A A1, A18).
- `writePointer(context, lane)` writes one JSON file per `(project, handle, host)` triple under `<context.dirs.state>/pointers/` atomically through `context.local.put`.
- `removePointer(context, lane)` removes only the file matching `(project, handle, host)` under `<context.dirs.state>/pointers/`.
- `forgetPointer(context, lane)` updates only the file matching `(project, handle, host)` to set `forgotten: true` and keeps the file on disk (Audit C L6).
- `findLane` and `allLanes` delete a pointer via `removePointer` when its host is reachable and `readLane` confirms the worktree or `lane.json` is gone. They never delete a pointer when a host cannot be reached.
- `worktreeAdd`, `worktreeRemove`, `worktreeMove`, `pruneWorktrees`, `branchDelete`, `branchRename`, `cloneIfMissing`, `bringHome`, and `dropRemoteBranch` mutate git worktrees, branches, clones, or `origin` branches through `io.exec(["git", ...])`.

### Concurrency and locking verdict (Audit C L8)

Workrex acquires an exclusive `flock` on `<git_common_dir>/.workrex.lock` (`GitConfigLock` in `src/git/config_lock.rs:10-35`) because it writes metadata for all worktrees into one shared `.git/config` file. In `lane`, each worktree owns its own `<worktree-git-dir>/lane.json` and `<worktree-git-dir>/sent.json`, and each pointer owns its own file under `pointers/`. `send` writes only `sent.json`, never `lane.json` (Audit A A18). `writeLane`, `writeSent`, and `writePointer` replace their target file in one atomic step through `io.put` (same-directory temp file and rename). Two commands can still race on one worktree's `lane.json` (for example `rename` and `close` running concurrently on the same lane), which cannot corrupt JSON because of atomic replacement. `lane` does not need a repository-wide `GitConfigLock`. Verdict for `GitConfigLock`: `drop` (per-worktree atomic JSON replaces shared `.git/config` metadata).

## Inputs

- Bound `Io` (`os`, `exec`, `put`, `read`, `shellArgv`) for all git and record operations.
- `Context` (`cwd`, `dirs.state`, `local`, `ioFor`) for pointer and cross-host lane operations.
- Pure configuration fields passed by callers: `worktree_dir`, `worktree_naming`, `worktree_prefix`, `main_branch`, `base_branch`, `layout.windowPrefix`, and `Host` (`os`, `projects`).
- Git repository state read via `git` with `--no-optional-locks` on read-only queries and `GIT_TERMINAL_PROMPT=0` to avoid interactive hangs.

## Behavior no flag shows

### Worktree path rule (`worktreePath`)

From `src/workflow/context.rs:68-91` and `src/util.rs:113-218`. Verdict: `carry`.

- Every worktree path uses the main worktree root, not a linked worktree root.
- When `worktree_dir` is unset, the path is `<main-parent>/<project-name>__worktrees/<handle>`, where `<project-name>` is the main worktree root's directory basename.
- When `worktree_dir` is set, placeholders in the raw template are validated before `{project}` substitution. An unterminated `{` or any `{...}` token other than `{project}` throws `LaneError("error", ...)`.
- Leading `~` or `~/` expands against `home` when provided (`~user` is left unchanged).
- Every `{project}` occurrence is replaced with the resolved project directory name.
- Absolute results are kept verbatim with forward slashes. Relative results are joined onto the main worktree root and lexically normalized (`.` and `..`). On a UNC path, `..` stops at the share root.
- The final path joins `<handle>` onto the resolved base directory with forward slashes.

### Handle rule (`deriveHandle`)

From `src/naming.rs:15-73` and `src/config.rs:1582-1590`. Verdict: `carry` (with expected difference for non-Latin scripts).

- If an explicit `name` is provided (`--name`), it bypasses both `worktree_naming` and `worktree_prefix` and is slugified directly.
- Otherwise, `worktree_naming` selects the input: `"full"` (default) keeps the full branch string, and `"basename"` trims trailing `/` characters and takes the last `/`-delimited segment.
- If `worktree_prefix` is set, it is prepended before slugification so prefix punctuation and case are slugified too.
- Slugification maps Latin diacritics (NFKD combining mark removal) and common Latin ligatures (`ß`, `æ`, `œ`, `ø`, `ł`, `đ`, `ð`, `þ`), lowercases ASCII, replaces non-alphanumeric runs with `-`, and trims leading and trailing `-`.
- Expected difference: Workrex uses the Rust `slug` and `deunicode` crates, which embed a full Unicode-to-ASCII transliteration table (`日本` becomes `ri-ben`, `Привет` becomes `privet`, `€` becomes `eu`). Because `lane` runs under Node with no install step and vendors only a YAML parser, it does not ship a `deunicode` table. NFKD decomposition still maps Unicode compatibility characters (such as `™` to `tm`), while non-Latin scripts and remaining non-ASCII symbols are stripped instead of transliterated, so a branch name with no ASCII or Latin characters throws `Handle cannot be empty` unless `--name` supplies an ASCII handle.
- The resulting handle is rejected if it is empty, contains `..`, starts with `/`, or contains whitespace.

### Branch naming (`branchName`, `isValidBranchName`, `parseForkBranchSpec`, `parseRemoteBranchSpec`)

From `src/command/add.rs:708-718,832-841`, `src/git/branch.rs:57-61,95-133`, `src/template.rs:75-194`, and `src/workflow/pr.rs:169-171`. Verdict: `carry`.

- Single-lane creation keeps the given branch name verbatim without slugifying it.
- Fork specifications (`owner:branch`, rejecting `://` and `git@`) resolve to local branch name `<owner>-<branch>`.
- Remote branch specifications (`<remote>/<branch>`) split on the first `/` and resolve the local branch name to `<branch>`.
- Multi-lane suffixes append `-<slugified-agent>`, `-<slugified-foreach-value>`, and `-<num>` when provided.
- `isValidBranchName` checks `git check-ref-format --branch <name>`.

### Base branch resolution (`defaultBranch`, `resolveBase`)

From `src/git/branch.rs:16-54`, `src/workflow/context.rs:31-56`, `src/workflow/create.rs:300-440`, and Audit C W6. Verdict: `carry`.

- `defaultBranch` checks `git symbolic-ref refs/remotes/origin/HEAD` (stripping `refs/remotes/origin/`), then `main`, then `master`. If none exist, it checks whether `HEAD` has commits and throws the matching `LaneError`.
- `resolveBase` resolves the starting ref in order: PR target (`prBase`), explicit CLI `--base` (`base`), configured `base_branch` (`configBase`), then the current branch (`git branch --show-current`).
- The literal value `"auto"` in `base` or `configBase` resolves to `mainBranch` if configured, else `defaultBranch`.
- Detached HEAD with no explicit or configured base throws `LaneError`.
- `Lane.base` records the resolved starting ref so `remove`, `merge`, and `rebase` measure unmerged work against `Lane.base` when it names an existing local branch, and against the default branch otherwise (Audit C W6).

### Session name and remote clone path (`sessionName`, `clonePath`, `projectOf`)

From `src/multiplexer/util.rs:21-23` and `src/git/remote.rs:274-356`. Verdict: `carry` (with `clonePath` new for Decision 0002).

- `sessionName(prefix, name)` concatenates `prefix` and `name` with nothing between.
- `projectOf(io, repo)` reads `remote.origin.url` and parses `owner/name` from `https://`, `http://`, `ssh://`, or SCP-style `git@host:owner/name[.git]` URLs. When there is no `origin` or `origin` is a local path or `file://` URL, it falls back to the main worktree root's project directory name (matching `config_project_name_in`: stripping a single `.git` suffix on a non-hidden bare directory, or taking the parent directory name for a hidden bare directory such as `.bare` or `.git`).
- `clonePath(host, project)` returns `<host.projects>/<name>` for project `owner/name` (or `<project>` when there is no `/`), normalized with forward slashes.

### Lane records, foreign records, and pointers

From `src/remote/cache.rs:23-280`, `src/remote/lifecycle.rs:760-795`, Audit A A1 and A18, Audit C S1, S5, S6, L6, and Decision 0002.

- Workrex stores local lane metadata in `.git/config` under `workrex.worktree.<handle>.*` and `branch.<branch>.workrex-base`, and stores remote workspace metadata under `$XDG_STATE_HOME/workrex/remote/<remote>/workspaces/<ws_id>.json` with `sent/<ws_id>.json` and `forgotten/<ws_id>`.
- Expected difference in `lane`: `lane` stores the full `Lane` JSON (including `mode`, `target`, `parentSession`, `headless`, `epoch`, `extraWindows`, `launch`, and `homecoming`) in `<worktree-git-dir>/lane.json`, and stores `SentTurn` in `<worktree-git-dir>/sent.json` beside it. Deleting the worktree deletes both files automatically.
- Ownership and foreign records: a record on this machine's disk is this machine's own when `lane.host === "local"`. A record on another host's disk is this machine's own when `lane.host === host`. Any other record is marked `foreign: true` by `listLanes` and excluded by `findLane`, `findTarget`, `allLanes`, `knownHandles`, and `assertFree`.
- Pointers: the machine that creates a lane keeps one small JSON file per `(project, handle, host)` triple under `<context.dirs.state>/pointers/`. File names include a sanitized prefix and a 16-hex-character SHA-256 hash of `project\0handle\0host`, so a forgotten pointer on one host and a live pointer for the same `(project, handle)` on another host coexist without collision on case-sensitive or case-insensitive filesystems.
- `writePointer` writes or replaces only the pointer for `(lane.project, lane.handle, lane.host)` without `forgotten`. `removePointer` deletes only that file. `forgetPointer` sets `forgotten: true` on that file and keeps it. `listPointers` returns every pointer file on disk, including forgotten ones, without contacting any host.
- A record with `homecoming.stage === "pulled"` is skipped by `findLane`, `findTarget`, and `assertFree`, and by `allLanes` unless `{ pulled: true }` is passed (Audit C S6; matches `find_here` in `src/remote/cache.rs:474-477`).
- A pointer with `forgotten: true` is skipped by `findLane`, `findTarget`, `allLanes`, `assertFree`, and `knownHandles`. Only `listPointers` returns it (Audit C L6).

### Finding lanes and worktrees (`findLane`, `findTarget`, `allLanes`, `knownHandles`, `assertFree`)

From `src/git/worktree.rs:306-360`, `src/command/mod.rs:88-131`, `src/remote/cache.rs:429-490`, `src/workflow/agent_resolve.rs:20-294`, and Audit C S3, S4, S6, W1. Verdict: `carry`.

- Accepted names: handle, branch name, `project:handle` (where `project` matches `owner/name`, the `<name>` segment of `owner/name`, or the repository directory basename), or a session reference (`lane.session` or an entry in `lane.extraWindows`).
- When `name` is null or omitted:
  - `findLane` finds the local worktree of the current repository whose path is the deepest component-wise prefix of `context.cwd` (`owning_worktree` in `src/util.rs:9-17`), and returns its own non-pulled `Lane`, or throws `notFound`.
  - `findTarget` returns that worktree as a `Target` even when `lane` is `null`. If `context.cwd` is not inside a registered worktree, it extracts a name using `resolve_name_from_path` (`src/command/mod.rs:106-131`: immediate child of the nearest `*__worktrees` ancestor, else `cwd` basename) and resolves that name.
- Lookup order when `name` is provided:
  1. Current project's lanes on this machine (and for `findTarget`, record-less worktrees of the current project, with a linked worktree beating the main worktree on handle ties per `WorktreeListing::by_handle`).
  2. Current project's pointers (read through `context.ioFor(pointer.host, pointer.mux)`; stale pointers whose worktree is gone on a reachable host are deleted).
  3. Other projects' pointers (read through `context.ioFor(pointer.host, pointer.mux)`).
- Precedence within a scope: direct session reference match first, then handle match, then branch match. A handle match beats a branch match across local and remote lanes in the same project (`find_worktree_in` and `find_here`).
- A tracked lane owns its handle within its project. After a pull, both lookup functions can return the local lane while its old host is offline and its pointer awaits cleanup.
- A matching offline handle blocks selection of an untracked worktree, a branch, or another project's lane. If two remote lanes share a branch and one host goes offline, both bare and qualified branch lookups name that host.
- Session references exist only in the host's lane record. If the host is unreachable and the reference has no other match, both lookup functions throw a `notFound` error. Use the project and handle to identify the unreachable host.
- Results are deduplicated by `(host, normalized worktree)` so a local lane that also has a local pointer never triggers false ambiguity.
- Zero matches throw `LaneError("notFound", ...)`. More than one match throws `LaneError("ambiguous", ...)`. When a matching live pointer sits on an unreachable host, `findLane` and `findTarget` throw `LaneError("error", ...)` naming the host rather than `notFound`, so `remove` can report the unreachable host or run `--force` forget (Audit C L6).
- `findLane` and `findTarget` resolve `project:handle` using the loaded lane's `project` and its repository directory name from anywhere on the machine, and ignore stale pointers whose indexed project no longer matches `lane.json`.
- A remote pointer records the controller checkout when written from that project. An outside write reuses its recorded checkout or infers it from pointers that identify a single verified controller checkout for the project. If neither is available, use the project identifier.
- Directory selectors use the controller checkout name. Remote clone and worktree container names do not supply aliases. If Git temporarily cannot read a recorded controller checkout, lookup and pointer refresh retain the binding. A missing root or a verified change of project invalidates it. Older remote pointers that store only a directory name keep that alias until refreshed from the controller checkout.
- A pointer is deleted as stale when its host confirms the worktree path is missing, resolves to a non-directory, or contains a symlink loop. A transient Git error leaves the pointer intact when the path is a directory or a link to a directory.
- `allLanes(context, { project, pulled })` joins local lanes of the current project with every non-forgotten pointer, reading each pointer through its own `Io`. It skips foreign records, skips `pulled` records unless `pulled: true`, drops stale pointers whose worktree is missing on reachable hosts, isolates failures per `(host, mux)` driver endpoint, and records unreachable hosts in `unreachable` without treating their lanes as gone.
- `knownHandles(context)` returns sorted unique handles from local lanes of the current repository and non-forgotten local pointers without calling `ioFor` on any remote host.
- `assertFree(context, { project, handle, branch })` reads `allLanes(context, { project })` and also checks non-forgotten pointers of any unreachable host in that project for both `handle` and `branch`, throwing `LaneError("error", ...)` if either is already claimed or cannot be verified while the host is unreachable. `branch` is optional because `rename` keeps the branch unless `-b` is passed (Audit C W1).

### GitHub-only remote transport (`ensurePushed`, `cloneIfMissing`, `bringHome`, `dropRemoteBranch`)

From Decision 0002, `src/remote/homecoming.rs:576-675`, `src/remote/lifecycle.rs:1003-1034`, and Audit C S5, S10.

- Expected difference (Decision 0002): Workrex pushes commits directly over SSH to a private node repository with no `origin`, and brings work home by exporting worktree and index snapshots over SSH (`export` and `hydrate` in `src/remote/homecoming.rs`). `lane` uses GitHub (`origin`) as the only code path between hosts.
- `ensurePushed(io, repo, ref)` runs only for remote lanes. It checks that `origin` exists and that `origin` already contains `ref` with no unpushed local commits ahead of `origin`. When `origin` has unfetched commits ahead of the local branch, it verifies ancestry against an ephemeral ref without rejecting the base. Explicit `refs/tags/<name>` checks tags on `origin` only, and local branch or tag names absent from `origin` are rejected even when their commit is already reachable from another `origin` branch. Ancestry expressions such as `v1.0~1` can use a published tag. When a local tag and branch share the name `release`, `release~1` uses the tag and `release@{0}` uses the branch reflog. Previous-checkout selectors such as `@{-1}@{u}` retain their tracking remote. A tracking ref belonging to another remote is rejected even if its tip is reachable from `origin`. This also applies to reflog entries such as `upstream/main@{0}` and upstream selectors that resolve to another remote. Commit SHAs and expressions such as `HEAD~1` pass when an existing `origin` branch contains the commit. Local lanes need no `origin` and accept any local ref.
- `cloneIfMissing(io, { path, project })` reuses an existing clone when both its forge and project match. It checks the effective fetch URL from `git remote get-url origin` after Git applies `insteadOf` rewrites. It accepts GitHub HTTPS and SSH URLs, including `www.github.com` and `ssh.github.com:443`. For an SSH alias, it passes the original case to `ssh -G` on the clone's host. An explicit `url` supplies the expected origin for test clones. Git expands the requested URL, including the default GitHub URL, using the same global and system rewrite rules as the initial clone. The existing clone’s local rewrites affect only its own origin. An incompatible directory raises an error. A missing clone uses the explicit URL or `https://github.com/<project>.git`.
- `bringHome(hostIo, local, { hostWorktree, localRepo, branch })`:
  1. Checks `isClean(hostIo, hostWorktree)` and refuses any modified or untracked files, listing every dirty path. Also refuses in-progress merge, rebase, cherry-pick, or revert states on the host, and refuses if the host worktree is not currently on `branch`.
  2. Resolves `head` from `refs/heads/<branch>` on the host and checks local diverged and checked-out conditions (including paused rebases) before pushing anything to `origin`.
  3. Reads the branch tip on `origin`. If it differs, pushes the inspected commit SHA to `refs/heads/<branch>`. Git's per-ref push status records whether this call created the branch, even if the same push failed for a tag. The error includes the rejected ref and reason.
  4. Fetches the origin branch into a unique temporary ref in `localRepo` and verifies it points to the inspected commit. After a failure, cleanup attempts to delete a branch this call created, with a lease on the inspected commit and `--no-follow-tags` so tag rejection cannot invalidate a successful deletion. If deletion fails, the error reports the branch and commit. A private Git ref in the host worktree records pending ownership for the origin push URL and branch. If recording ownership also fails, the error includes that failure.
  5. Updates `refs/heads/<branch>` in `localRepo`: creates it atomically if absent (`createdLocal: true`), no-ops if already at `head` (unless checked out in `hydrate` mode), fast-forwards if local is an ancestor of `head` and not checked out or paused in a rebase in any worktree, and refuses diverged or checked-out local branches with the exact `hydrate` or `keepBranch` messages above.
  6. Returns `{ created, head, createdLocal }`. A retry on the same host worktree recovers `created: true` when the pending commit still matches the branch tip on origin. The retry claims the record atomically and restores it on failure. For a fast-forward, the old and new object IDs in the push report must match the recorded and inspected commits, respectively. Git may abbreviate either ID. An intervening push from another actor invalidates ownership.
- `dropRemoteBranch(io, repo, branch)` deletes `branch` from `origin` (`git push origin --delete <branch>`), succeeding idempotently if the branch is already absent on `origin`.

### Cleanliness and removal primitives (`isClean`, `worktreeRemove`, `branchDelete`)

From `src/git/status.rs:34-146`, `src/git/branch.rs:218-231`, and Audit C W3. Verdict: `carry`.

- `isClean(io, worktree)` runs `git --no-optional-locks status --porcelain=v1 -z --untracked-files=all`, skips rename and copy source records so paths starting with `??` and a space are never misclassified (`src/git/status.rs:99-114`), and returns `{ staged, unstaged, untracked }`.
- `worktreeRemove(io, repo, { path, force })` runs `git worktree remove` and passes `--force` only when `force` is true. Only the clean-up pass uses it; normal teardown removes trees by renaming aside and pruning (Audit C W3).
- `branchDelete(io, repo, { branch, force })` runs `git branch -d` when `force` is false and `git branch -D` when `force` is true.

## Workrex code inventory

Every Workrex item cited in issue #57 under `src/` is accounted for below with either its export in `git.mjs` or `lanes.mjs` or its parity verdict.

### `src/command/mod.rs`

| Workrex item | Location | `lane` export or verdict | Notes |
|---|---|---|---|
| `HookPhase` | `src/command/mod.rs:46-50` | carry (unit 41, `hooks.mjs`) | Modeled by `HookVars.kind` in `types.mjs` and handled by `hooks.mjs`. |
| `announce_hooks` | `src/command/mod.rs:54-82` | carry (unit 41, `hooks.mjs`) | Hook announcement belongs with hook execution in `hooks.mjs`. |
| `resolve_name` | `src/command/mod.rs:88-96` | `lanes.mjs`: `findLane`, `findTarget` | Explicit name or `cwd`-based fallback resolution. |
| `resolve_name_from_path` | `src/command/mod.rs:106-131` | `lanes.mjs`: `resolveNameFromPath` | Nearest `*__worktrees` child or basename fallback, used by `findTarget`. |

### `src/naming.rs`

| Workrex item | Location | `lane` export or verdict | Notes |
|---|---|---|---|
| `derive_handle` | `src/naming.rs:15-38` | `lanes.mjs`: `deriveHandle` | Explicit name bypasses strategy and prefix; otherwise strategy, prefix, slugify, validate. Expected difference: non-Latin scripts are stripped rather than transliterated via `deunicode`. |
| `derive_target_name` | `src/naming.rs:40-44` | `lanes.mjs`: `deriveHandle` | Calling `deriveHandle("", { name })` performs slugification and validation (same non-Latin expected difference). |
| `validate_parent_session` | `src/naming.rs:46-55` | `lanes.mjs`: `validateParentSession` | Rejects blank strings and control characters without slugifying. |

### `src/util.rs`

| Workrex item | Location | `lane` export or verdict | Notes |
|---|---|---|---|
| `PROJECT_PLACEHOLDER` | `src/util.rs:155` | `lanes.mjs`: `PROJECT_PLACEHOLDER` | Constant `"{project}"` used in `worktreePath`. |
| `canon_or_self` | `src/util.rs:106-108` | carry (internal helper in `lanes.mjs`) | Path normalization and realpath fallback for local path comparisons. |
| `expand_worktree_dir` | `src/util.rs:172-218` | `lanes.mjs`: `worktreePath` | Validates placeholders, expands `~` and `{project}`, resolves relative templates against main root. |
| `format_compact_age` | `src/util.rs:257-280` | carry (unit 9, `status.mjs`) | Duration formatting lives in `status.mjs` (`formatElapsed`). |
| `format_elapsed_duration` | `src/util.rs:302-315` | carry (unit 9, `status.mjs`) | Mapped to `formatElapsed(ms, "precise")` in `status.mjs`. |
| `format_elapsed_secs` | `src/util.rs:284-298` | carry (unit 9, `status.mjs`) | Mapped to `formatElapsed(ms, "coarse")` in `status.mjs`. |
| `owning_worktree` | `src/util.rs:9-17` | `lanes.mjs`: `owningWorktree` | Deepest component-wise prefix match used by `findLane` and `findTarget`. |
| `write_atomic_durable` | `src/util.rs:25-60` | carry (`context.mjs`: `Io.put`) | `writeLane`, `writeSent`, and `writePointer` write atomically through `Io.put`. |

### `src/git/mod.rs`

| Workrex item | Location | `lane` export or verdict | Notes |
|---|---|---|---|
| `ForkBranchSpec` | `src/git/types.rs:10-13` | `git.mjs`: `parseForkBranchSpec` | Returned shape `{ owner, branch }`. |
| `GitConfigLock` | `src/git/config_lock.rs:10-35` | drop | Replaced by per-worktree atomic `lane.json` and `sent.json` writes via `io.put` (Audit C L8). |
| `RepositoryIdentity` | `src/git/security.rs:71-77` | drop | Workrex host-side `.git` symlink hardening for direct git subprocesses; `lane` runs git via `Io.exec` without ambient shell execution. |
| `WorktreeAttachment` | `src/git/worktree.rs:11-22` | carry (`types.mjs`: `Lane.headless`) | Modeled directly by `Lane.headless` boolean (Audit C S1). |
| `WorktreeListing` | `src/git/worktree.rs:333-360` | `git.mjs`: `worktreeList` | Returns porcelain worktree entries including `isMain`, `bare`, `branch`, `detached`. |
| `WorktreeNotFound` | `src/git/types.rs:16-18` | carry (`errors.mjs`: `LaneError("notFound")`) | Mapped to `LaneError` of kind `notFound`. |
| `abort_merge_in_worktree` | `src/git/merge.rs:168-175` | `git.mjs`: `abortMerge` | Runs `git merge --abort`. |
| `branch_exists` | `src/git/branch.rs:64-66` | `git.mjs`: `branchExists` | Takes `(io, repo, ref)` explicitly; no implicit cwd variant. |
| `branch_exists_in` | `src/git/branch.rs:85-92` | `git.mjs`: `branchExists` | Runs `git rev-parse --verify --quiet <ref>`. |
| `commit_with_editor` | `src/git/merge.rs:6-17` | carry (unit 20, `commands/merge.mjs`) | Interactive TTY commit belongs to `merge` command; libraries never run interactive editors. |
| `config_project_name_in` | `src/git/worktree.rs:655-694` | `lanes.mjs`: `projectOf` | Bare and non-bare directory name rule used as fallback when no `origin` URL is present. |
| `create_worktree_in` | `src/git/worktree.rs:65-98` | `git.mjs`: `worktreeAdd` | Creates worktree with optional `-b` and unsets auto-upstream unless `trackUpstream` is true. |
| `delete_branch_in` | `src/git/branch.rs:218-231` | `git.mjs`: `branchDelete` | Uses `-d` when `force` is false and `-D` when `force` is true. |
| `ensure_fork_remote` | `src/git/remote.rs:194-257` | `git.mjs`: `ensureForkRemote` | Adds or updates `fork-<owner>` matching `origin` URL scheme. |
| `ensure_worktree_window_token_in` | `src/git/worktree.rs:466-476` | drop | Replaced by `Lane.session` and `Lane.extraWindows` (Audit C S1, S2). |
| `fetch_prune` | `src/git/remote.rs:62-68` | `git.mjs`: `fetchRemote` | Supported via `fetchRemote(io, repo, remote, { prune: true })`. |
| `fetch_refspec_in` | `src/git/remote.rs:78-91` | `git.mjs`: `fetchRemote` | Supported via `fetchRemote(io, repo, remote, { refspec })`. |
| `fetch_remote` | `src/git/remote.rs:45-47` | `git.mjs`: `fetchRemote` | Explicit `(io, repo, remote)` signature. |
| `fetch_remote_in` | `src/git/remote.rs:50-59` | `git.mjs`: `fetchRemote` | Runs `git fetch <remote>`. |
| `find_worktree` | `src/git/worktree.rs:301-303` | `lanes.mjs`: `findTarget` | Explicit `Context` replaces implicit cwd lookup. |
| `find_worktree_in` | `src/git/worktree.rs:306-320` | `lanes.mjs`: `findTarget` | Handle beats branch, linked worktree beats main worktree on handle tie. |
| `get_all_worktree_meta_key_in` | `src/git/worktree.rs:523-550` | drop | Replaced by `listLanes` reading `<worktree-git-dir>/lane.json`. |
| `get_all_worktree_modes_in` | `src/git/worktree.rs:553-589` | drop | Replaced by `Lane.mode` inside `lane.json` (Audit C S1). |
| `get_branch_base` | `src/git/branch.rs:407-409` | drop | Replaced by `Lane.base` in `lane.json` (`migrate` reads legacy git config directly per Audit C L9). |
| `get_branch_base_in` | `src/git/branch.rs:412-428` | drop | Replaced by `Lane.base` in `lane.json`. |
| `get_branch_for_worktree` | `src/git/branch.rs:300-305` | `git.mjs`: `currentBranch` | Runs `git branch --show-current`. |
| `get_current_branch_in` | `src/git/branch.rs:143-148` | `git.mjs`: `currentBranch` | Returns branch name or `null` when HEAD is detached. |
| `get_default_branch` | `src/git/branch.rs:11-13` | `git.mjs`: `defaultBranch` | Explicit `(io, repo)` signature. |
| `get_default_branch_in` | `src/git/branch.rs:16-54` | `git.mjs`: `defaultBranch` | Checks `origin/HEAD`, then `main`, then `master`. |
| `get_git_common_dir_in` | `src/git/repo.rs:205-234` | `git.mjs`: `gitCommonDir` | Runs `git rev-parse --git-common-dir` and resolves relative results. |
| `get_gone_branches` | `src/git/branch.rs:308-326` | `git.mjs`: `goneBranches` | Lists branches with `[gone]` upstream tracking status. |
| `get_main_worktree_root` | `src/git/worktree.rs:645-647` | `git.mjs`: `mainWorktreeRoot` | Explicit `(io, cwd)` signature. |
| `get_main_worktree_root_in` | `src/git/worktree.rs:650-746` | `git.mjs`: `mainWorktreeRoot` | Resolves bare root or primary worktree root from porcelain output. |
| `get_merge_base` | `src/git/branch.rs:234-236` | `git.mjs`: `isMerged` | `isMerged` resolves local `into` or `origin/<into>` automatically. |
| `get_merge_base_in` | `src/git/branch.rs:239-254` | `git.mjs`: `isMerged` | Local ref preferred, falling back to `origin/<into>`. |
| `get_remote_url` | `src/git/remote.rs:132-146` | `git.mjs`: `remoteUrl` | Runs `git config --get remote.<name>.url`. |
| `get_repo_owner` | `src/git/remote.rs:274-356` | `git.mjs`: `parseRemoteProject` | Extracts `{ owner, name }` from remote URLs; used by `projectOf` and `ensureForkRemote`. |
| `get_repo_root` | `src/git/repo.rs:159-172` | `git.mjs`: `repoRoot` | Runs `git rev-parse --show-toplevel`. |
| `get_repo_root_if_present` | `src/git/repo.rs:90-92` | `git.mjs`: `repoRoot` | Callers catch `LaneError` or use internal probe when outside a repo. |
| `get_repo_root_if_present_in` | `src/git/repo.rs:94-140` | `git.mjs`: `gitDir` | Returns git directory or fails cleanly outside a git repo. |
| `get_repository_key_in` | `src/git/repo.rs:237-239` | `git.mjs`: `gitCommonDir` | Normalized common git directory identifies a repository across worktrees. |
| `get_unmerged_branches` | `src/git/branch.rs:257-259` | `git.mjs`: `isMerged` | `isMerged(io, repo, { branch, into })` checks ancestry directly. |
| `get_unmerged_branches_in` | `src/git/branch.rs:262-295` | `git.mjs`: `isMerged` | Checks `git merge-base --is-ancestor`. |
| `get_worktree_attachment` | `src/git/worktree.rs:430-432` | drop | Replaced by `Lane.headless` in `lane.json` (Audit C S1). |
| `get_worktree_attachment_in` | `src/git/worktree.rs:434-441` | drop | Replaced by `Lane.headless` in `lane.json`. |
| `get_worktree_mode` | `src/git/worktree.rs:519-521` | drop | Replaced by `Lane.mode` in `lane.json`. |
| `get_worktree_mode_opt` | `src/git/worktree.rs:504-506` | drop | Replaced by `Lane.mode` in `lane.json`. |
| `get_worktree_mode_opt_in` | `src/git/worktree.rs:509-515` | drop | Replaced by `Lane.mode` in `lane.json`. |
| `get_worktree_path` | `src/git/worktree.rs:281-296` | `lanes.mjs`: `findTarget` | Branch lookup resolves to the worktree's `Target.worktree`. |
| `get_worktree_target_session` | `src/git/worktree.rs:486-488` | drop | Replaced by `Lane.target` in `lane.json`. |
| `get_worktree_target_session_in` | `src/git/worktree.rs:490-492` | drop | Replaced by `Lane.target` in `lane.json`. |
| `get_worktree_target_window` | `src/git/worktree.rs:478-480` | drop | Replaced by `Lane.target` in `lane.json`. |
| `get_worktree_target_window_in` | `src/git/worktree.rs:482-484` | drop | Replaced by `Lane.target` in `lane.json`. |
| `get_worktree_window_session` | `src/git/worktree.rs:494-496` | drop | Replaced by `Lane.parentSession` in `lane.json`. |
| `get_worktree_window_session_in` | `src/git/worktree.rs:498-500` | drop | Replaced by `Lane.parentSession` in `lane.json`. |
| `get_worktree_window_token` | `src/git/worktree.rs:458-460` | drop | Replaced by `Lane.session` and `Lane.extraWindows` in `lane.json`. |
| `get_worktree_window_token_in` | `src/git/worktree.rs:462-464` | drop | Replaced by `Lane.session` and `Lane.extraWindows` in `lane.json`. |
| `has_missing_admin_dir` | `src/git/status.rs:29-31` | `git.mjs`: `gitDir` | Missing admin directory causes `gitDir` to fail, identifying broken metadata. |
| `has_staged_changes` | `src/git/status.rs:139-141` | `git.mjs`: `isClean` | Callers check `staged.length > 0`. |
| `has_tracked_changes` | `src/git/status.rs:45-58` | `git.mjs`: `isClean` | Callers check whether `staged` or `unstaged` is non-empty. |
| `has_uncommitted_changes` | `src/git/status.rs:34-41` | `git.mjs`: `isClean` | Callers check all three lists in `isClean`. |
| `has_unstaged_changes` | `src/git/status.rs:144-146` | `git.mjs`: `isClean` | Callers check `unstaged.length > 0`. |
| `has_untracked_files` | `src/git/status.rs:61-74` | `git.mjs`: `isClean` | Callers check `untracked.length > 0`. |
| `is_git_repo` | `src/git/repo.rs:76-78` | `git.mjs`: `repoRoot` | Explicit `(io, cwd)` probe. |
| `is_git_repo_in` | `src/git/repo.rs:81-88` | `git.mjs`: `gitDir` | Checks whether a directory is inside a git repository. |
| `is_path_ignored` | `src/git/repo.rs:9-20` | `git.mjs`: `isPathIgnored` | Runs `git check-ignore -q <path>`. |
| `is_valid_branch_name` | `src/git/branch.rs:57-61` | `git.mjs`: `isValidBranchName` | Runs `git check-ref-format --branch <name>`. |
| `linked_worktree_admin_dir` | `src/git/status.rs:16-27` | `git.mjs`: `gitDir` | Resolves the worktree's own git admin directory. |
| `linked_worktree_registration_in` | `src/git/worktree.rs:157-211` | `git.mjs`: `worktreeList` | Porcelain worktree listing reports every registered worktree. |
| `list_remotes` | `src/git/remote.rs:8-10` | `git.mjs`: `listRemotes` | Explicit `(io, repo)` signature. |
| `list_remotes_in` | `src/git/remote.rs:13-29` | `git.mjs`: `listRemotes` | Runs `git remote`. |
| `list_worktrees` | `src/git/worktree.rs:323-325` | `git.mjs`: `worktreeList` | Explicit `(io, repo)` signature. |
| `list_worktrees_in` | `src/git/worktree.rs:328-330` | `git.mjs`: `worktreeList` | Uses NUL-delimited fields on Git 2.36 and later to preserve newlines in paths. Older Git versions use newline-delimited porcelain and cannot distinguish embedded newlines. |
| `list_worktrees_with_main_in` | `src/git/worktree.rs:376-386` | `git.mjs`: `worktreeList` | Includes `isMain` flag on the main worktree entry. |
| `local_branch_exists` | `src/git/branch.rs:69-71` | `git.mjs`: `localBranchExists` | Explicit `(io, repo, branch)` signature. |
| `local_branch_exists_in` | `src/git/branch.rs:74-82` | `git.mjs`: `localBranchExists` | Runs `git show-ref --verify --quiet refs/heads/<branch>`. |
| `merge_in_worktree` | `src/git/merge.rs:20-27` | `git.mjs`: `mergeInWorktree` | Runs `git merge <branch>`. |
| `merge_squash_in_worktree` | `src/git/merge.rs:40-47` | `git.mjs`: `mergeInWorktree` | Supported via `{ squash: true }`. |
| `migrate_worktree_meta` | `src/git/worktree.rs:121-154` | drop | `rename` updates `lane.json` directly via `writeLane` instead of copying `.git/config` keys. |
| `move_worktree` | `src/git/worktree.rs:105-117` | `git.mjs`: `worktreeMove` | Runs `git worktree move <from> <to>`. |
| `parse_fork_branch_spec` | `src/git/branch.rs:115-133` | `git.mjs`: `parseForkBranchSpec` | Parses `owner:branch` while rejecting URLs and `git@`. |
| `parse_remote_branch_spec` | `src/git/branch.rs:95-111` | `git.mjs`: `parseRemoteBranchSpec` | Splits `<remote>/<branch>` on first `/`. |
| `project_identity` | `src/git/worktree.rs:631-639` | `lanes.mjs`: `projectOf`, `git.mjs`: `mainWorktreeRoot` | Main worktree root and project identity resolution. |
| `prune_worktrees_in` | `src/git/worktree.rs:223-230` | `git.mjs`: `pruneWorktrees` | Runs `git worktree prune`. |
| `rebase_branch_onto_base` | `src/git/merge.rs:30-37` | `git.mjs`: `rebaseOnto` | Runs `git rebase <base>`. |
| `remote_exists_in` | `src/git/remote.rs:38-42` | `git.mjs`: `listRemotes` | Callers check whether the remote name is in `listRemotes`. |
| `remove_worktree_meta_at` | `src/git/worktree.rs:592-628` | drop | `lane.json` lives inside the worktree's own git directory and is pruned with it. |
| `rename_branch` | `src/git/branch.rs:209-215` | `git.mjs`: `branchRename` | Runs `git branch -m <old> <new>`. |
| `reset_hard` | `src/git/merge.rs:158-165` | `git.mjs`: `resetHard` | Runs `git reset --hard <ref>`. |
| `resolve_fork_remote_name` | `src/git/remote.rs:176-189` | `git.mjs`: `resolveForkRemoteName` | Returns `origin`, matching remote, or `fork-<owner>` without mutating config. |
| `set_branch_base_in` | `src/git/branch.rs:382-391` | drop | Replaced by `Lane.base` in `lane.json`. |
| `set_worktree_attachment_in` | `src/git/worktree.rs:443-456` | drop | Replaced by `Lane.headless` in `lane.json`. |
| `set_worktree_meta_in` | `src/git/worktree.rs:395-410` | drop | Replaced by `writeLane`. |
| `stash_apply` | `src/git/merge.rs:123-130` | `git.mjs`: `stashApply` | Runs `git stash apply --index <ref>`. |
| `stash_push` | `src/git/merge.rs:72-109` | `git.mjs`: `stashPush` | Creates a stash and returns its commit SHA or `null` if nothing was stashed. |
| `switch_branch_in_worktree` | `src/git/merge.rs:50-63` | `git.mjs`: `switchBranch` | Runs `git switch <branch>`. |
| `unset_branch_base_in` | `src/git/branch.rs:394-404` | drop | Replaced by `Lane.base` in `lane.json`. |
| `untracked_paths` | `src/git/status.rs:79-96` | `git.mjs`: `isClean` | Returned as `untracked` list from NUL-delimited porcelain output. |
| `worktree_branch_in` | `src/git/worktree.rs:242-252` | `git.mjs`: `worktreeList` | Each worktree entry reports `branch` or `null` for detached HEAD. |
| `worktree_exists_in` | `src/git/worktree.rs:31-43` | `git.mjs`: `worktreeList` | Callers check whether any entry matches the branch. |
| `worktree_registration_exists_in` | `src/git/worktree.rs:213-220` | `git.mjs`: `worktreeList` | Callers check whether any entry matches the normalized worktree path. |

### `src/remote/cache.rs`

| Workrex item | Location | `lane` export or verdict | Notes |
|---|---|---|---|
| `Homecoming` | `src/remote/cache.rs:49-75` | carry (`types.mjs`: `Lane.homecoming`) | Stored in `lane.json` on the host; `findLane`, `findTarget`, `allLanes`, and `assertFree` honor `stage: "pulled"`. |
| `WorkspaceRecord` | `src/remote/cache.rs:86-258` | carry (`types.mjs`: `Lane`, `Pointer`) | Replaced by `Lane` in `<worktree-git-dir>/lane.json` and `Pointer` under `pointers/`. |
| `WorkspaceState` | `src/remote/cache.rs:27-31` | drop | Workrex node provisioning handshake state; `lane` runs no node daemon. |
| `all` | `src/remote/cache.rs:382-387` | `lanes.mjs`: `allLanes`, `listPointers` | `allLanes` reads live records across hosts; `listPointers` reads local pointer files. |
| `claimed` | `src/remote/cache.rs:445-451` | `lanes.mjs`: `assertFree` | Checks handle and optional branch uniqueness per project across all hosts. |
| `find_here` | `src/remote/cache.rs:467-485` | `lanes.mjs`: `findLane`, `findTarget` | Excludes `pulled` records; handle beats branch. |
| `for_project` | `src/remote/cache.rs:419-425` | `lanes.mjs`: `allLanes` | `allLanes(context, { project })` narrows results to one project. |
| `now` | `src/remote/cache.rs:345-350` | carry (`types.mjs`: `Context.now`) | Controller timestamps come from `context.now()`. |
| `sent_turn` | `src/remote/cache.rs:324-327` | `lanes.mjs`: `readSent`, `writeSent` | Stored as `sent.json` beside `lane.json` (Audit A A18). |

### `src/remote/agents.rs`

| Workrex item | Location | `lane` export or verdict | Notes |
|---|---|---|---|
| `SentAgent` | `src/remote/agents.rs:435-439` | drop | Workrex node observation wrapper; `lane` reads `driver.status` uniformly for local and host lanes. |
| `capture` | `src/remote/agents.rs:481-492` | carry (drivers + unit 22, `commands/capture.mjs`) | Replaced by `driver.capture(lane.session, opts)` through `LaneDriver`. |
| `find_pane` | `src/remote/agents.rs:63-84` | `lanes.mjs`: `findLane` | Session reference lookup matches `lane.session` and `lane.extraWindows`. |
| `find_target` | `src/remote/agents.rs:29-45` | `lanes.mjs`: `findLane`, `findTarget` | Handles `project:handle` and unqualified names across local and host lanes. |
| `hosts` | `src/remote/agents.rs:354-360` | carry (unit 7, `config.mjs`) | Replaced by `Config.hosts` and `hostFor`. |
| `label` | `src/remote/agents.rs:235-237` | carry (unit 22, `commands/status.mjs`) | Display formatting belongs to `status` and `list` commands. |
| `observations` | `src/remote/agents.rs:377-393` | drop | Workrex background observer RPC; `lane` calls `driver.status` directly. |
| `rows` | `src/remote/agents.rs:88-153` | carry (unit 22, `commands/status.mjs`) | Status table row assembly belongs to `commands/status.mjs`. |
| `send` | `src/remote/agents.rs:395-433` | carry (drivers + unit 23, `commands/send.mjs`) | Replaced by `driver.send` plus `writeSent` in `lanes.mjs`. |
| `sent_agent` | `src/remote/agents.rs:441-467` | carry (unit 9, `status.mjs`) | Turn-fence evaluation lives in `status.mjs` (`waitFor`) using `readSent`. |

### `src/state/store.rs` and `src/state/types.rs`

| Workrex item | Location | `lane` export or verdict | Notes |
|---|---|---|---|
| `AgentStateSource` | `src/state/store.rs:128-142` | drop | Workrex flat-file vs recovery-manifest CAS; `lane` uses `Lane.epoch` and `driver.alive` for `resurrect` (Audit C S11). |
| `ReconciledAgentReport` | `src/state/store.rs:161-170` | drop | Workrex hook-file census; `lane` reads agent state from the multiplexer driver. |
| `RecoveryAgentChoice` | `src/state/store.rs:250-282` | drop | Workrex historical agent ranking; `Lane.agent` records the lane's agent directly. |
| `ResurrectionAgentState` | `src/state/store.rs:145-149` | drop | Replaced by `Lane` (`session`, `epoch`, `agent`, `mode`, `target`, `parentSession`). |
| `StateStore` | `src/state/store.rs:32-34` | `lanes.mjs`: `readLane`, `writeLane`, `readSent`, `writeSent`, pointer functions | Per-worktree `lane.json`, `sent.json`, and `pointers/` replace the central `StateStore`. |
| `AgentState` | `src/state/types.rs:74-207` | drop | Replaced by live `AgentObservation` from `LaneDriver.status` and persisted `Lane` fields. |
| `PaneKey` | `src/state/types.rs:20-67` | drop | Replaced by opaque `Lane.session` references owned by each driver. |

### `src/workflow/agent_resolve.rs`

| Workrex item | Location | `lane` export or verdict | Notes |
|---|---|---|---|
| `AgentTarget` | `src/workflow/agent_resolve.rs:274-280` | `lanes.mjs`: `findLane` | Uniform `Lane` covers both local and remote lanes. |
| `find_worktree_root` | `src/workflow/agent_resolve.rs:40-48` | `git.mjs`: `repoRoot` | Resolves the worktree root for a directory via git. |
| `match_agents_to_worktree` | `src/workflow/agent_resolve.rs:300-313` | `lanes.mjs`: `owningWorktree` | Deepest component-wise worktree prefix match; each lane records its own `session`. |
| `resolve_agent_target` | `src/workflow/agent_resolve.rs:282-294` | `lanes.mjs`: `findLane` | Resolves handle, branch, `project:handle`, or session reference across local and remote lanes. |
| `resolve_worktree_agent` | `src/workflow/agent_resolve.rs:230-233` | `lanes.mjs`: `findLane` | Each lane carries one recorded agent session (`Lane.session`). |
| `resolve_worktree_agents_from_snapshot` | `src/workflow/agent_resolve.rs:62-97` | `lanes.mjs`: `findLane`, `allLanes` | Resolves unqualified and `project:handle` selectors with `notFound` and `ambiguous` refusals. |
