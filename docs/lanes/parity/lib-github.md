# Parity: `lib/github.mjs`

Source of truth for GitHub pull request lookups in `plugins/pstack/skills/lane/scripts/lib/github.mjs`. Derived from Workrex tag `v0.1.284-rex.2` (`src/github.rs`, `src/workflow/pr.rs`, `src/command/list.rs`, `src/workflow/list.rs`, and `src/command/add.rs`) and `docs/lanes/audit/lifecycle.md` entry L2.

## Flags

`lib/github.mjs` is a shared library and accepts no CLI flags of its own. Flags that pass pull request references (`add --pr`, `add --forge`, `list --no-pr`) belong to their command parity files.

| Long name | Short name | Value | Default | Effect | Verdict |
|---|---|---|---|---|---|
| `--pr` | - | `<PR_REF>` | none | Parsed by `parsePrRef` for `add --pr` (number or GitHub pull request URL). | carry |
| `--forge` | - | `<FORGE>` | `github` | Selects GitHub or GitLab in Workrex (`src/workflow/pr.rs:13-17`). GitLab support is removed under decision 0002. | drop |

## Exit codes

As a library, `github.mjs` never prints, exits, or sets an exit code (`docs/lanes/plan.md`, Rules for every unit). Every refusal throws a `LaneError` from `errors.mjs` with `kind: "error"`, which `cli.mjs` prints to standard error and maps to exit code `1`.

| Condition | Library behavior | Resulting CLI exit code | Verdict |
|---|---|---|---|
| `cwd` does not exist when running `gh` | Throws `LaneError("error", ...)` reporting the missing working directory (disambiguated from missing `gh` by probing `gh --version`). | 1 (unless caller treats as no data) | carry |
| `gh` executable is missing or not on `PATH` | Throws `LaneError("error", ...)` naming `gh` and the install URL (`src/github.rs:474-479`). | 1 (unless caller treats as no data) | carry |
| `gh` is not authenticated (exit code `4` or auth error on stderr, excluding non-GitHub-remote messages) | Throws `LaneError("error", ...)` naming `gh auth login` and `GH_TOKEN`. | 1 (unless caller treats as no data) | carry |
| `gh` fails for another reason (network error, invalid repository, bad JSON) | Throws `LaneError("error", ...)` with the `gh` subcommand and trimmed stderr. | 1 (unless caller treats as no data) | carry |
| `io.exec` rejects with `LaneError("timeout", ...)` | Propagates the timeout `LaneError` unchanged. | 124 | carry |
| `prByNumber` receives a pull request number that does not exist | Returns `null` when `gh pr view` reports the pull request cannot be resolved. | 0 (caller decides) | carry |
| `prForBranch` finds no matching pull request | Returns `null`. | 0 | carry |
| `listPrs` finds no pull requests in the repository | Returns `[]`. | 0 | carry |
| `parsePrRef` receives a GitLab merge request URL | Throws `LaneError("error", ...)` explaining that only GitHub pull requests are supported (decision 0002). | 1 | drop |
| `parsePrRef` receives `0`, a non-numeric string, an `http://` URL, or a non-pull URL | Throws `LaneError("error", ...)` (`src/workflow/pr.rs:101-128`). | 1 | carry |

## Output

`github.mjs` produces no stdout or stderr output. Progress spinners (`src/workflow/pr.rs:201`, `src/workflow/list.rs:109`) are `drop` (`docs/lanes/plan.md`, Deliberate differences and Data shapes rules). Terminal summaries in `add --pr` and `list` belong to those commands.

### Returned `Pr` shape

All three lookup functions return the same normalized `Pr` record, populated from one `gh` JSON field list (`number,state,headRefName,headRefOid,mergeCommit,isCrossRepository,baseRefName,isDraft,headRepositoryOwner,title,author`).

| Field | Type | GitHub JSON field | Workrex source and carried caller | Verdict |
|---|---|---|---|---|
| `number` | `number` | `number` | `PrSummary.number` (`src/github.rs:67`), `list` (`src/command/list.rs:74`), `add --pr` (`src/workflow/pr.rs:207`), `worktrees --prune` | carry |
| `state` | `"open" \| "merged" \| "closed"` | `state` (lowercased from `OPEN`, `MERGED`, `CLOSED`) | `PrDetails.state` (`src/github.rs:22`), `PrSummary.state` (`src/github.rs:69`), `list` (`src/command/list.rs:67-72`), `add --pr` (`src/workflow/pr.rs:212`), `worktrees --prune` | carry |
| `branch` | `string` | `headRefName` | `PrDetails.head_ref_name` (`src/github.rs:17`), `PrBatchItem.head_ref_name` (`src/github.rs:572`), `list` (`src/workflow/list.rs:209`), `add --pr` (`src/workflow/pr.rs:209,240-243`) | carry |
| `head` | `string` | `headRefOid` | `worktrees --prune` checks that a merged pull request matches the branch head commit (`docs/lanes/plan.md`, Clean-up pass) | carry |
| `mergeCommit` | `string \| null` | `mergeCommit.oid` (`null` when absent) | `worktrees --prune` and `types.mjs` `Pr` shape | carry |
| `fork` | `boolean` | `isCrossRepository` | `PrDetails::is_fork` (`src/github.rs:40-42`), `add --pr` (`src/workflow/pr.rs:226-244`) | carry |
| `base` | `string` | `baseRefName` | `PrDetails.base_ref_name` (`src/github.rs:19`), `pr_base_branch` (`src/workflow/pr.rs:176-179,249`), `add --pr` sets `Lane.base` to the pull request target (`docs/lanes/plan.md`, Data shapes and base rule) | carry |
| `draft` | `boolean` | `isDraft` | `PrDetails.is_draft` (`src/github.rs:24`), `PrSummary.is_draft` (`src/github.rs:71`), `list` draft icon (`src/command/list.rs:68`), `add --pr` draft warning (`src/workflow/pr.rs:218,314`) | carry |
| `headOwner` | `string \| null` | `headRepositoryOwner.login` | `PrDetails.head_repository_owner` (`src/github.rs:21`), `PrListResult.head_repository_owner` (`src/github.rs:317`), `find_pr_by_head_ref` owner match (`src/github.rs:371`), `add --pr` fork remote and branch prefix (`src/workflow/pr.rs:227-244`) | carry |
| `title` | `string` | `title` | `PrDetails.title` (`src/github.rs:25`), `PrSummary.title` (`src/github.rs:68`), `add --pr` (`src/workflow/pr.rs:207,270`), `resolve_fork_branch` (`src/workflow/pr.rs:320`) | carry |
| `author` | `string \| null` | `author.login` | `PrDetails.author` (`src/github.rs:26`), `add --pr` (`src/workflow/pr.rs:208,271`) | carry |
| `url` | - | `url` | `PrSummary.url` (`src/github.rs:80,380,624`). No carried-over command reads `url`; only sidebar and dashboard open PR URLs. | drop |
| `checks` | - | `statusCheckRollup` | `PrSummary.checks` (`src/github.rs:74,191-293`). Only sidebar and dashboard display check rollups (`src/ui/pr_status.rs`). | drop |
| `check_meta` | - | `statusCheckRollup` | `PrSummary.check_meta` (`src/github.rs:77,88-98`). Only sidebar and dashboard display check timing and failing names. | drop |
| `closing_issues` | - | `closingIssuesReferences` | `PrSummary.closing_issues` (`src/github.rs:83,542-561`). Only sidebar and dashboard format closing issues. | drop |

Note: `types.mjs` currently declares the first six fields (`number`, `state`, `branch`, `head`, `mergeCommit`, `fork`). The five additional `carry` fields (`base`, `draft`, `headOwner`, `title`, `author`) are tracked in a separate shared-type change against `types.mjs` and `docs/lanes/plan.md`.

### Returned `parsePrRef` shape

`parsePrRef(value)` returns `{ number: number, ref: string }`, where `number` is a positive integer and `ref` is `"refs/pull/<number>/head"`.

## Effects

`github.mjs` makes no writes to disk, git configuration, cache files, or multiplexers.

- Workrex's disk caches (`pr_status_cache.json` and `check_status_cache.json` in `src/github.rs:1313-1413`) serve only the dashboard and sidebar; they are `drop`.
- Fork remote creation (`git::ensure_fork_remote` in `src/workflow/pr.rs:230,324`) is a git write owned by `add` (unit 16) and `git.mjs` (unit 8), not `github.mjs`.

## Inputs

`github.mjs` reads no environment variables or config keys directly. It runs `gh` through the bound `Io` passed as the first argument (`io.exec(["gh", ...], { cwd })`), so `gh` inherits `PATH`, `GH_TOKEN`, `GITHUB_TOKEN`, `GH_CONFIG_DIR`, and `GH_HOST` from the `Io` environment on whichever host the `Io` is bound to.

## Behavior no flag shows

1. **Single-call batch listing (`lifecycle.md` L2).** `listPrs(io, { cwd })` runs one `gh pr list --state all --limit 200 --json ...` call per repository (`src/github.rs:581-583`, `src/workflow/list.rs:110`), so `list` and `worktrees --prune` never issue one `gh` call per branch.
2. **Branch lookup with optional owner filter.** `prForBranch(io, { cwd, branch, owner? })` runs `gh pr list --head <branch> --state all --limit 50 --json ...` (`src/github.rs:324-340`). Because `gh pr list --head` matches fork pull requests as well as same-repository pull requests (newest first) and does not accept `owner:branch`, `prForBranch` requires `fork === false` when `owner` is omitted so an owner-less lookup returns only the repository's own pull request and never hides it behind a fork pull request. A fork pull request is returned only when `owner` is given, using ASCII case-insensitive comparison against `headOwner` (`src/github.rs:368-371`).
3. **Pull request lookup by number.** `prByNumber(io, { cwd, number })` runs `gh pr view <number> --json ...` (`src/github.rs:455-470`). Unlike Workrex's `get_pr_details_in`, which returns an error on missing pull requests, `prByNumber` returns `null` when `gh` reports the pull request does not exist, matching the `Promise<Pr | null>` contract in `docs/lanes/plan.md`.
4. **Fork detection via `isCrossRepository`.** Workrex checks `headRepositoryOwner.login != current_repo_owner` after reading the `origin` remote (`src/github.rs:40-42`, `src/workflow/pr.rs:223-226`). `github.mjs` reads GitHub's own `isCrossRepository` boolean directly in the same `gh` query so callers do not need a separate git remote lookup to know whether a pull request comes from a fork, while also exposing `headOwner` for fork remote naming.
5. **Missing or logged-out `gh` error handling.** Workrex's `find_pr_by_head_ref` and `list_prs_in` swallow missing or failing `gh` and return empty data, whereas `get_pr_details_in` returns an error (`src/github.rs:344-360,474-493,595-605`). In `lane`, all three functions throw one clear `LaneError("error", ...)` when `gh` is missing or not authenticated, instead of crashing or hiding the cause. Callers that only decorate output, such as `list`, catch the `LaneError` and treat it as no data; callers that depend on accurate data (`add --pr`, `worktrees --prune`) surface the error.
6. **Argument-list execution on any host.** Every `gh` call passes an argv array through `io.exec` with `{ cwd }` and never constructs a shell string, so lookups work identically on macOS, Linux, and Windows hosts.
7. **Pull request URL parsing.** `parsePrRef` accepts a positive integer (number or decimal string, with an optional leading `+` matching Rust `u32::from_str` in `src/workflow/pr.rs:101,122`) or an `https://<host>/<owner>/<repo>/pull/<number>` URL with an optional trailing slash, supporting self-hosted GitHub Enterprise hosts (`src/workflow/pr.rs:101-134`). It rejects `0`, `http://` URLs, `/issues/` URLs, URLs with trailing segments like `/files`, query strings, and GitLab merge request URLs.

## Workrex source items

Every item listed under "Workrex code" in issue #69 and every helper in `src/github.rs` and `src/workflow/pr.rs`:

| Workrex file | Item | Verdict | `lane` home or reason |
|---|---|---|---|
| `src/github.rs` | `PrSummary` | carry | Replaced by `Pr` returned by `prForBranch`, `prByNumber`, and `listPrs`; sidebar/dashboard fields (`checks`, `check_meta`, `url`, `closing_issues`) dropped. |
| `src/github.rs` | `PrDetails` | carry | Merged into `Pr` returned by `prByNumber`. |
| `src/github.rs` | `find_pr_by_head_ref` | carry | `prForBranch(io, { cwd, branch, owner? })` in `lib/github.mjs`. |
| `src/github.rs` | `get_pr_details`, `get_pr_details_in` | carry | `prByNumber(io, { cwd, number })` in `lib/github.mjs`. |
| `src/github.rs` | `list_prs_in` | carry | `listPrs(io, { cwd })` in `lib/github.mjs` (`lifecycle.md` L2). |
| `src/github.rs` | `list_open_prs`, `list_branch_summaries`, `list_branch_summaries_batch`, `aggregate_checks`, `load_pr_cache`, `save_pr_cache`, `load_check_cache`, `save_check_cache` | drop | Only the dashboard and sidebar call these functions. |
| `src/workflow/pr.rs` | `CheckoutRef` | carry | `prHeadRef(number)` in `lib/github.mjs` returns `"refs/pull/<number>/head"`. GitLab `refs/merge-requests/<number>/head` is `drop` (decision 0002). |
| `src/workflow/pr.rs` | `Forge` | drop | GitLab support is dropped under decision 0002; GitHub is the only forge. |
| `src/workflow/pr.rs` | `PrReference` | carry | `parsePrRef(value)` in `lib/github.mjs` parses PR numbers and GitHub HTTPS PR URLs; GitLab MR URLs are `drop` (decision 0002). |
| `src/workflow/pr.rs` | `detect_remote_branch`, `detect_remote_branch_dry_run` | drop | Git remote and `owner:branch` detection is git-only and called exclusively by `src/command/add.rs:838,840`; handled by `add` (unit 16) and `git.mjs` (unit 8), not `github.mjs`. |
