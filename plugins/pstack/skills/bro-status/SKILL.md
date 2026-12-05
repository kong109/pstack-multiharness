---
name: bro-status
description: Give a brief, plain-English /bro status check covering the last owner instructions and current goal, what is done versus remaining (including waves, lanes, or issues for big workflows), and how many blocking issues exist with a one-line summary of each. Use for /bro-status or when the user asks for a quick plain-language status update.
---

# Bro status

Give the user a fast, scannable plain-English check-in that takes ten seconds to read. Use [`/bro`](../bro/SKILL.md)'s voice: everyday words, short sentences, zero jargon, no filler.

## Gather live state first

Keep this turn strictly read-only. Never edit files, start jobs, or mutate state.

Before replying, verify real current state from what applies to this session:

- The user's last substantive instructions in this conversation (ignore system notices and subagent completions when identifying the last owner instructions).
- Your active checklist, decision trail, or plan file if one exists.
- Live status of any in-flight subagents, Workrex lanes (`workrex status`), open PRs, or CI checks relevant to the current goal. Never report an item as done or running from stale memory when a quick read checks it.

## Reply format

Keep the entire reply concise so it fits comfortably on one screen. Use exactly these three short parts in order:

### 1. Goal

In 1 to 3 plain sentences, summarize the last owner instructions driving your current work and what "done" looks like.

### 2. Done vs. remaining

Give a tight snapshot of completed work and remaining work.

- For single-track work, list short plain bullets under **Done** and **Remaining** (or **In progress**).
- For large multi-step workflows (waves, Workrex lanes, PR stacks, or issue queues), open with a compact rollup line naming waves, lanes, or issues done versus remaining (for example `Wave 1: 3/3 done · Wave 2: 1/3 done, 2 running · Wave 3: 0/2 queued`), followed by one short phrase per active or remaining item.
- Leave out commit hashes, file paths, command invocations, and raw log noise unless an issue number or lane name is needed to identify an item.

### 3. Blockers

Lead with the exact count of owner-blocking issues (for example **0 blockers** or **3 blockers**).

- Count only true owner-blocking items (decisions, approvals, missing access, or irreversible calls only the owner can make). Work you can handle yourself is not a blocker.
- When the count is `0`, write `0 blockers. Nothing is waiting on you.` and stop.
- When the count is `1` or more, list one super brief line per blocker (under 15 words each, plain words, no full option tables), and close with: `Run /bro-survey when you want to walk through and decide them.`
