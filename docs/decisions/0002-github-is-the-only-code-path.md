# 0002. GitHub is the only path code takes to a lane

Status: accepted, 2026-12-07

## Context

Workrex pushed the base branch straight from the controlling machine to a private copy of the repository on the other host. That copy had no `origin`. Every brief had to tell the agent to add the remote and fetch before it could open a pull request. The direct push also needed a git transport for each multiplexer and each operating system.

## Decision

A host keeps an ordinary clone of each project. To start a lane, the host fetches the base from `origin` and cuts the worktree from it. If the project is not cloned on the host yet, the tool clones it from GitHub. For a `github.com` repository, the host clones with the SSH form when `gh config get git_protocol -h github.com` prints `ssh` on that host and with HTTPS otherwise; origins on other hosts are cloned as given. Work returns as pull requests.

A base that is not on the remote is refused. The message names the ref to push.

This rule is about lanes on another host. A lane on the local machine is a worktree of the repository it was started in. It needs no remote, and its base can be any local ref.

## Consequences

- A lane cannot start from commits that exist only on one machine. Push first.
- Starting a lane needs GitHub to be reachable from the host.
- Briefs lose the add-origin step, and a lane's checkout behaves like any other clone.
- The tool carries no git transport of its own.
- Work on another host comes home the same way. For `merge` of a lane on another host and for `remote pull`, the host pushes the lane's branch and this machine fetches it. Changes that are not committed do not travel; the command refuses and lists them.
- Worktrees that Workrex created on other hosts have no `origin` and cannot be adopted. They are finished or removed before the switch.
