# Audit A: agent status and turns

This audit compared the plan at commit `4cc5365` with Workrex at `v0.1.284-rex.2`. Its line numbers are that commit's. The plan has since taken each fix. Where an entry and the plan differ, the plan is current. Entries marked `unit-local` are for the unit that builds the code: its parity file settles them.

Scope: status, waiting, the fence `send` leaves, stalls, launches, exit codes, and reaping. Plan at commit `4cc5365` (`docs/lanes/plan.md`). Issues are cited as `issues/Uxx.md`. Workrex at tag `v0.1.284-rex.2`; paths are `src/...`. Every source rule below was read in the source. No Workrex command was run.

Classes: `shared shape` (a type or rule unit 1 fixes, or one that units running side by side share), `wrong rule` (the plan or an issue misstates Workrex), `unit-local` (one unit's parity file can settle it).

Counts: 26 gaps: 14 shared shape, 5 wrong rule, 7 unit-local. Gaps that are both a wrong rule and a typed shape are counted once, as `shared shape` (A4, A7, A11).

## The data model the gaps add up to

Most shared-shape gaps below have one fix. Here it is in one place, so the plan can take it whole. Each gap then cites the part it needs.

```ts
/** What a driver sees in one pane, at one read. Every time in it is on the clock of the machine the multiplexer runs on. */
type AgentObservation = {
  state: DriverState;           // see A6 for the mapping to a lane status
  changedAt: string | null;     // ISO 8601: when `state` last changed. null when the agent in this pane has reported no state since the pane started
  activeAt: string | null;      // ISO 8601: the agent's last sign of activity of any kind (a report, output). null when the driver cannot tell
  now: string;                  // ISO 8601: that machine's clock at this read
  title?: string;               // the pane title, if the multiplexer has one
  app?: string;                 // the pane's foreground program, if the multiplexer has it
};

interface LaneDriver {
  // ...
  /** null: no agent runs in the pane: the pane is gone, or its program exited and the shell has the foreground.
   *  Throws when the host cannot be reached; that is never null. */
  status(session: string): Promise<AgentObservation | null>;
  /** Calls onChange with each new observation, and with null once the agent is gone. */
  watch(session: string, onChange: (seen: AgentObservation | null) => void, signal: AbortSignal): Promise<void>;
  /** `paste` sends `text` as a bracketed paste; otherwise it is typed. */
  send(session: string, text: string, opts: { submit: boolean; paste: boolean }): Promise<void>;
  /** Key names are tmux's: "Enter", "Escape", "C-c", "C-d", ... Each driver translates them. */
  keys(session: string, keys: string[]): Promise<void>;
};

type Lane = {
  // ...the fields the plan has, minus sentAt
  launch: { at: string; prompted: boolean } | null;   // controller clock; written whenever an agent is started in the lane
};

/** The fence `send` leaves, in its own file beside lane.json (A18). */
type SentTurn = {
  at: string;                         // controller clock; when the text was sent. The fence lapses 120 s later
  state: DriverState | null;          // the state just before the send; null when there is no baseline
  changedAt: string | null;           // that state's changedAt, on the host's clock; null when there is no baseline
};
```

## Gaps

### A1. The fence needs a baseline, not a send time (review 7, finding 1: verified)

- Class: shared shape.
- Plan: `docs/lanes/plan.md` line 84 (`sentAt`), line 221 (`waitFor` skips a state whose `updatedAt` is not after `sentAt`), line 373 (`since: string | null`). `issues/U09.md` line 24. `issues/U23.md` line 34.
- Source: `src/state/sent.rs` lines 7-30; `src/command/send.rs` lines 79-90; `src/command/wait.rs` lines 215-232; `src/remote/agents.rs` lines 419-428; `src/remote/node/observe.rs` lines 737-750.
- What the source does:
  - `send` reads the agent's state just before it sends and stores it with that state's own timestamp: `TurnFence { status, status_ts, sent_at: cache::now() }`. For a remote agent the node returns the state and its timestamp on the node's clock; `sent_at` is the laptop's clock.
  - `admits`, exactly: with no baseline (`status_ts` is None), any state that is not None is admitted. With a baseline whose status is `Working`, a later state is admitted when `ts >= baseline`. With any other baseline, only when `ts > baseline`. A state with no timestamp is never admitted.
  - So a send to a working agent admits the `done` of the turn already running: Workrex does not hold the queued prompt's turn apart from it.
  - `lapsed(now)` is `now >= sent_at + 120`. Only `sent_at` and `now` are compared, both on the controller's clock.
  - `wait` applies the fence only while it has not lapsed. `send --wait` applies it with no lapse.
- Smallest change: replace `Lane.sentAt` with the `SentTurn` above, stored per A18. In the plan, replace line 221 with:
  > `send` reads `driver.status` just before it sends and records a `SentTurn`: the controller's time, and the state and `changedAt` it read. `waitFor` admits an observation when: the baseline is null and the state is known; or the baseline state is `working` and `changedAt` is at or after the baseline's; or `changedAt` is after the baseline's. It compares `changedAt` only with the baseline's `changedAt`: the same driver, so the same clock. The fence lapses for `wait` 120 s after `at`, by the controller's clock. `send --wait` never lapses it. This is `TurnFence::admits` and `lapsed` in `src/state/sent.rs`.

### A2. Comparing times at one-second resolution needs the host's clock (same_second)

- Class: shared shape.
- Plan: lines 133-134 say nothing about whose clock `updatedAt` is on, or at what resolution. `issues/U09.md` line 43 lists `same_second` and `sleep_to_next_second` with no rule.
- Source: `src/state/sent.rs` lines 32-43; `src/command/send.rs` lines 109-130 and 79; `src/remote/node/observe.rs` lines 718-737.
- What the source does: every status time is whole Unix seconds. Before it sends, `send` checks `same_second`: the state is `done` or `waiting` and `status_ts >= now`. If so it sleeps to the next second and reads again, up to 3 times. If the state is still in the current second after that, the fence gets no baseline (`baseline = !same_second(...)`). For a remote agent, the node runs this check on its own clock (`now()` on the node, lines 724 and 737). The check exists because a new turn's `done` could carry the same second as the last turn's `done`, and `>` would reject it.
- Smallest change: add `now` to what `status` returns, on the same clock as `changedAt` (the `AgentObservation` above). Add to the plan:
  > Times in an observation are on the clock of the machine the multiplexer runs on. `send` compares `changedAt` with that observation's `now`, never with the controller's clock. `changedAt` is compared at whole-second resolution, as Workrex does, and `send` keeps Workrex's same-second rule (`src/state/sent.rs`). The controller's clock is used only for `SentTurn.at`, `Lane.launch.at`, and the deadlines `lane` itself sets.

### A3. `updatedAt` must be two times: when the state changed, and when the agent was last active

- Class: shared shape.
- Plan: line 133. `issues/U12.md`, `U13.md`, `U14.md` line 27 ("when the state last changed"). `issues/U38.md` line 24 ("the time of the pane's last activity").
- Source: `src/state/mod.rs` lines 274-281 and 353; `src/state/reported.rs` lines 64-77; `src/command/reap_agents.rs` lines 128-139; `src/command/status.rs` lines 206-209.
- What the source does: Workrex keeps two times per agent. `status_ts` is when the status last changed: a hook that repeats the current status keeps the old `status_ts` ("Preserve existing status_ts if status hasn't changed"), and a Rex report applies only when the status differs. `updated_ts` is the time of the hook's last write of any kind. The fence, `same_second`, and `status`'s elapsed time use `status_ts`. `reap-agents` measures age from `updated_ts.or(status_ts)`.
- Why it matters: with one time that means "state last changed", `reap-agents` would exit an agent whose `working` turn has run longer than `--hours` while it is still busy. With one time that means "last activity", as U38 says, the text `send` types is activity, and the fence admits the last turn's `done` at once.
- Smallest change: replace `updatedAt` with `changedAt` and `activeAt` as in `AgentObservation`. Give U12-U14 and U38 the same two definitions. `conformance` checks that `changedAt` does not move when the same state is read twice, and that typing into the pane does not move it.

### A4. Stalls: two rules, and the launch they need (review 7, finding 2: verified, with three additions)

- Class: shared shape (also a wrong rule in the plan text).
- Plan: line 237 ("`working` with no change past the stall threshold is `stalled`"). `issues/U09.md` lines 21 and 25. `Lane` (lines 74-86) has no launch.
- Source: `src/multiplexer/types.rs` lines 133-159 (`FIRST_HOOK_GRACE_SECS = 30`, `Launch { at, prompted, at_shell }`, `stalled`) and lines 335-341 (`pane_status`); `src/command/wait.rs` lines 241-246, 273-291, 339-351; `src/command/send.rs` lines 18 and 227-262; `src/state/launched.rs` lines 1-8 and 283; `src/multiplexer/mod.rs` lines 971-990.
- What the source does:
  - `wait` and `status` stall: the pane has no status at all (`pane_status` returns `Stalled` only in the `(None, Some(launch))` arm), the launch carried a prompt, and 30 s have passed since the launch. Once the agent reports any status, the launch record is dropped and the agent never stalls again, even if its status later clears.
  - `send --wait` stall: the fence's baseline state was not `working`, and no admitted state has been seen within 5 s of the first observation after the send (`seen_since`, not the send itself). Exit 6.
  - Three points the review did not state:
    - The launch time is recorded before the agent command is typed into the pane's shell, and `at_shell` is computed from it: the pane's foreground program equals the shell recorded at launch. `send` uses `at_shell` for exit 5, and `send --wait` for exit 7 (see A5).
    - A launch is recorded only for an agent whose status hooks are installed (`mod.rs` lines 971-980). The comment says why: "Without hooks it would never leave the record and would read as stalled forever." In `lane` the equivalent is a driver that cannot report state for that agent, such as tmux.
    - For a remote agent, `wait` moves the node's launch time onto the laptop's clock before it compares it with the laptop's `now` (`wait.rs` lines 339-346).
- Smallest change:
  - Add `launch: { at: string; prompted: boolean } | null` to `Lane`, with `at` on the controller's clock. Then the 30 s grace compares two controller times, and no skew is needed.
  - `startSession` returns `{ session, launch }`. `add`, `open`, `resurrect`, and `remote pull` write both into the record. Name that rule in the plan, so units 16, 18, 26, and 42 agree.
  - Replace the stall sentence on line 237 with:
    > A lane is `stalled` when its observation has no known state and a null `changedAt`, `lane.launch.prompted` is true, the driver can report state for that agent, and 30 s have passed on the controller's clock since `lane.launch.at` (`FIRST_HOOK_GRACE_SECS`, `src/multiplexer/types.rs`). `send --wait` has its own stall: when the baseline state was not `working`, and no admitted state is seen within 5 s of the first observation after the send, it exits 6 (`src/command/send.rs`).
  - Correct `issues/U09.md` lines 21 and 25 to match.

### A5. What `status` returning null means, and what `alive` means

- Class: shared shape.
- Plan: line 134 types `status` as `... | null` and never says what null means. Line 137 `alive`. Line 218 uses `alive` for `resurrect`. `issues/U42.md` line 27 sends the brief "once the agent is up" without saying how that is read.
- Source: `src/state/store.rs` lines 1579-1607 (a foreground command change drops the agent); `src/state/launched.rs` lines 191-195 (`at_shell`); `src/command/send.rs` lines 132-144 and 153-163; `src/remote/agents.rs` lines 472-479; `src/command/wait.rs` lines 241-263 and 307-357; `src/remote/observe.rs` lines 229-235; `src/command/reap_agents.rs` lines 86-118.
- What the source does: Workrex keeps four cases apart.
  - The pane is gone.
  - The pane is alive but the agent has exited and the shell has the foreground. Reconcile drops an agent whose pane's foreground command changed ("agent exited (e.g., "node" -> "zsh")"), and `at_shell` covers an agent that has not reported yet.
  - The agent runs but has no status.
  - The host cannot be observed: `RemoteProgress::Unknown` and `SentAgent::Unobserved` keep waiting and never count as gone.
  - The first two cases give `send` exit 5 (`agent_not_found`), `send --wait` exit 7, and `wait` exit 3. They are also how `reap-agents` sees an agent exit after `C-c`: the foreground command changed, or the pane is gone.
- Smallest change: document `status` as in the `LaneDriver` sketch above. Add to the plan:
  > `driver.status` returns null when no agent runs in the pane: the pane is gone, or its program exited and the pane's shell has the foreground. It throws when the host cannot be reached. A caller never reads a throw as gone: `wait` keeps waiting, and `status` reports the host as unreachable. `alive` is about the session only, for `resurrect`.

  `conformance` gets a case for each of the four.

### A6. The state mapping: `idle` is no status, not `done`

- Class: wrong rule.
- Plan: line 237 ("`idle` after `working` counts as `done`, because some agents never report `done`"; "`docs/lanes/parity/lib-status.md` settles `error` and `idle`"). `issues/U09.md` line 22.
- Source: `src/multiplexer/rex/status.rs` lines 15-27 and 73-87; `src/state/reported.rs` lines 64-77.
- What the source does:
  - `shown_status`: `blocked` is `Waiting`, `working` is `Working`, `error` is `Done` ("AgentStatus has no failed state, so an error shows as done"), and `done` is `Done`. Anything else, `idle` included, is no status: `ReportedStatus::Idle`.
  - `apply` sets `status = None` for `Idle`: "At rest with nothing to show, such as after an interrupt". So an idle agent is not `done` in Workrex. `wait --status done` does not return for it. `status` shows `-`. `send --wait` refuses it with exit 8.
  - The plan's rule matches `pane-agent.mjs`, not Workrex. Its `screenWatch` treats `told === "idle" && worked` as rest.
  - "After `working`" also needs memory across reads. `laneStatus` is a pure function of one observation, so it cannot hold that memory.
- Smallest change: replace the mapping on line 237 with:
  > `working` is `working`; `blocked` is `waiting`; `done` and `error` are `done`; `idle` and `unknown` are no status (`src/multiplexer/rex/status.rs`, `shown_status`).

  Drop the sentence that defers `error` and `idle` to the parity file. If `lane` wants idle-after-working as `done` for agents that never report `done`, list it as an expected difference with its reason.

### A7. No status is not an error, and `laneStatus` cannot express it

- Class: shared shape (`laneStatus` is a typed export), with a wrong rule.
- Plan: line 66 ("A lane's status is one of `working`, `waiting`, `done`, or `stalled`"). Line 237 ("A missing or `unknown` state is a `LaneError` of kind `unknownStatus` (`send` exit 8)"). Line 372 (`laneStatus(...): "working" | "waiting" | "done" | "stalled"`).
- Source: `src/command/status.rs` lines 201-209; `src/command/send.rs` lines 153-183; `src/command/wait.rs` lines 226-246; `src/command/reap_agents.rs` lines 146-153.
- What the source does: with no status, `status` prints `-` and its JSON `status` is `"-"`. `wait` keeps waiting, or reports a stall per A4. `send` without `--wait` sends anyway. Only `send --wait` refuses, with `agent_status_unknown` (8), and it checks this before it sends. `reap-agents` labels the agent `unknown`.
- Smallest change: on line 372, type the export as `laneStatus(observation, thresholds, now): "working" | "waiting" | "done" | "stalled" | null`, where null is no status. Replace the `unknownStatus` sentence with:
  > No status is a status of its own: `status` prints `-`, and `wait` keeps waiting. Only `send --wait` refuses it, with `unknownStatus` (exit 8), before it sends anything.

  Make the same change on line 66.

### A8. A lane with no running agent is `notFound`, not `gone`, and `wait` does not refuse it

- Class: wrong rule.
- Plan/issue: `issues/U09.md` line 27 ("A lane whose session is closed has no agent. Give that one refusal, a `LaneError` of kind `gone`, for every command that needs an agent.").
- Source: `src/workflow/agent_resolve.rs` lines 248-260 (`only_agent`: `NotFound`, "No agent running in worktree '{name}'"); `src/command/send.rs` lines 185-190 and 237-243; `src/command/wait.rs` lines 212-266.
- What the source does: `send`, `capture`, and `run` on a worktree with no live agent fail with `agent_not_found`, exit 5. `agent_gone` (7) occurs only during `send --wait`, once the agent the text went to disappears. `wait` refuses nothing here:
  - With no agent seen yet, it keeps waiting, because the agent "may not have started yet" (lines 264-266).
  - If it has seen the agent during this wait and the agent disappears, it exits 3 when the worktree still exists.
  - If the worktree is gone, it prints `<name>: merged (<elapsed>)` and counts the lane as reached, exit 0.
- Smallest change: replace `issues/U09.md` line 27 with:
  > A lane with no running agent (`session` null, or `status` null) is `notFound` (exit 5) for `send`, `capture`, and `run`. `gone` (exit 7) is only for `send --wait`, when the agent disappears after the send. `wait` never refuses such a lane: it waits for an agent to appear, exits 3 only for an agent it saw during this wait, and counts a lane whose worktree is gone as reached.

### A9. `wait`'s exit codes: no 2, and every refusal is 1

- Class: wrong rule (plan table), with a shared rule.
- Plan: lines 51-57 (`wait` 2 "unknown worktree"; 0 "every lane reached the target status"). `issues/U24.md` line 31 ("maps ... a `notFound` from `findLane`"). Line 208: `cli.mjs` returns `EXIT[kind]` for any uncaught `LaneError`.
- Source: `src/command/wait.rs` lines 19-43 (doc: "Its errors lose their agent error kind: `wait` exits 1 on a bad target and keeps its own exit codes, such as 4 for stalled"), 65-75, 124-142, 160-176, 247-258, and the test `an_unresolvable_wait_target_is_a_plain_error` at lines 375-388; `src/main.rs` lines 64-74; `src/cli.rs` lines 108-162 (the target parser passes every value through, so clap never rejects a name).
- What the source does:
  - An unknown or ambiguous name exits 1 with a plain error. The agent error kind is stripped on purpose, so that an ambiguous target (4) cannot read as "stalled". An invalid `--status` also exits 1.
  - Exit 0 means: every name reached the target, or was merged or removed. With `--any`, the first one did.
  - Nothing in `wait.rs` exits 2. The 2 comes from `skills/workrex/SKILL.md` line 113, which disagrees with the source.
- Smallest change: in the table, drop `wait` 2 and add:
  > `wait` 1: timeout, an unknown or ambiguous name, or an invalid `--status`

  Change the 0 row to "each lane, or with `--any` one lane, reached the target status or had its worktree removed". Replace `issues/U24.md` line 31 with:
  > `wait` catches every `LaneError` that `findLane` throws (`notFound`, `ambiguous`, ...) and returns 1, so no refusal reaches `cli.mjs`, where `ambiguous` would become 4, `wait`'s code for stalled.

### A10. Agent errors print a stable name that `LaneError` does not carry

- Class: shared shape (`errors.mjs` is written whole by unit 1).
- Plan: line 178 (`LaneError`), line 181 (`EXIT`), line 208 ("prints its message to standard error"). `issues/U01.md` line 23.
- Source: `src/agent_error.rs` lines 25-35 (`name`); `src/main.rs` lines 69-71 (`eprintln!("Error: {}: {err:#}", kind.name())`); `src/cli.rs` lines 585-590 (send's help: "Failures print a stable error name and exit with its code"); `skills/workrex/SKILL.md` lines 121-133.
- What the source does: an agent error prints `Error: <name>: <message>`, where the names are `agent_waiting`, `ambiguous_target`, `agent_not_found`, `send_stalled`, `agent_gone`, `agent_status_unknown`, and `timeout`. The help text and the skill promise those names to scripts. Any other error prints Rust's `Error: <message>` and exits 1.
- Smallest change: add to `errors.mjs`:
  ```ts
  const NAME = { waiting: "agent_waiting", ambiguous: "ambiguous_target", notFound: "agent_not_found", stalled: "send_stalled", gone: "agent_gone", unknownStatus: "agent_status_unknown", timeout: "timeout" };
  ```
  Change line 208 to: "`cli.mjs` prints `Error: <NAME[kind]>: <message>` for a kind in `NAME`, `Error: <message>` otherwise, and returns `EXIT[kind]`."

### A11. Elapsed time has two formats, not one

- Class: shared shape (`formatElapsed` is a typed export).
- Plan: line 374 (`formatElapsed(ms: number): string`). `issues/U09.md` line 26 ("the one function that turns a duration into the text `status`, `wait`, `send`, and `reap-agents` print").
- Source: `src/util.rs` lines 284-298 (`format_elapsed_secs`: `45s`, `5m`, `2h`, `2h 5m`) and lines 300-315 (`format_elapsed_duration`: `45s`, `5m 03s`, `2h 05m`). `status` and `reap-agents` use the first (`status.rs` line 551, `reap_agents.rs` lines 20 and 31). `wait` and `send` use the second (`wait.rs` lines 162, 170, 234, 251; `send.rs` line 54).
- Smallest change: type it as `formatElapsed(ms: number, style: "coarse" | "precise"): string`. Say that `status` and `reap-agents` use `coarse`, and `wait` and `send` use `precise`.

### A12. `waitFor`'s typed signature cannot serve `send --wait` or `wait`

- Class: shared shape (typed export, line 373; consumers 23 and 24 start after 9, but the type is fixed in the plan).
- Plan: line 373; `issues/U09.md` line 23; `issues/U23.md` line 34.
- Source: `src/command/send.rs` lines 21-24, 50-56, 227-271; `src/cli.rs` lines 605-622 and 1298-1312; `src/command/wait.rs` lines 124-279.
- What the source does: the two waits differ.
  - Target. `send --wait` ends at any status in `--until`, which defaults to `done,waiting`. `wait` ends at one `--status`, `done` by default.
  - Result. `send` prints which status it reached.
  - Stall. `send` has the 5 s activity window. `wait` has the launch grace.
  - Fence. `send` never lapses it. `wait` lapses it at 120 s.
  - Gone. `send --wait` is gone as soon as the agent is. `wait` counts gone only for an agent it saw during this wait.
  - Polling. `send` polls every 250 ms, `wait` every 2 s.
- Smallest change:
  ```ts
  waitFor(driver: LaneDriver, session: string, opts: {
    until: Array<"working" | "waiting" | "done">;
    fence: SentTurn | null;
    mode: "send" | "wait";         // send: 5 s activity stall, no lapse, gone at once. wait: launch-grace stall, 120 s lapse, gone only after the agent was seen
    launch: Lane["launch"];
    timeoutMs?: number; signal?: AbortSignal;
  }): Promise<{ outcome: "reached"; status: "working" | "waiting" | "done" } | { outcome: "timeout" | "gone" | "stalled" }>
  ```

### A13. `watch` passes only the state, so the fence cannot run on events

- Class: shared shape (`LaneDriver`, fixed by unit 1, implemented by units 12, 13, 14, and 38 at once).
- Plan: line 136 (`onChange: (state: DriverState) => void`).
- Source: `src/state/sent.rs` lines 17-25 (admission needs the timestamp); `src/command/send.rs` lines 134-144 (gone is an event too).
- What the source does: every admission decision needs the state's timestamp, and the wait has to learn that the agent is gone.
- Smallest change: change `onChange` to `(seen: AgentObservation | null) => void`, called with null once the agent is gone, as in the sketch.

### A14. How `send` types into an agent depends on the agent

- Class: shared shape (`LaneDriver.send` and `AgentLaunch`, both typed by unit 1; units 10, 12, 13, 14, and 38 run side by side).
- Plan: line 130 (`send(session, text, { submit })`); lines 115-119 (`AgentLaunch`).
- Source: `src/multiplexer/mod.rs` lines 667-711; `src/multiplexer/agent.rs` lines 19-28, 109-111, and 233-235; `src/command/send.rs` lines 80-85.
- What the source does: `send_prompt_to_agent` picks a delivery from the agent's profile.
  - An agent whose profile uses bracketed paste (Codex) gets a paste, then Enter.
  - Text with a newline gets a paste, a 100 ms pause, then Enter.
  - An agent that needs a pause after `!` (Claude Code) gets `!`, a 50 ms pause, the rest, then Enter.
  - Otherwise the text is typed, then Enter.
  - The profile comes from the agent's kind, else the configured agent, else its command line.
- Smallest change: add `input: "type" | "paste"` and `bangDelay: boolean` to `AgentLaunch`. Change `send`'s options to `{ submit: boolean; paste: boolean }`. Add the rule:
  > `send.mjs` reads the profile with `resolveAgent(profiles, lane.agent)` and passes `paste` from it. A `!` delay is the command's job: it sends `!` alone, waits 50 ms, then sends the rest.

### A15. Key names for `keys` are not fixed

- Class: shared shape (four drivers implement `keys` at once; units 23 and 24 call it).
- Plan: line 131 (`keys(session, keys: string[])`); line 218 and `issues/U24.md` line 32 (reap exits the agent "with keys").
- Source: `src/command/reap_agents.rs` lines 91 and 96 (`"C-c"`, then `"C-d"`); `src/multiplexer/rex.rs` lines 669 and 2464-2474 (`key_input` maps tmux-style names for Rex). `pane-agent.mjs` keeps its own maps per multiplexer (`TMUX_KEYS`, `REX_KEYS`).
- Smallest change: on line 131, add "Key names are tmux's (`Enter`, `Escape`, `C-c`, `C-d`, `BSpace`, `Up`, ...). Each driver translates them." Add a `conformance` case for `C-c`.

### A16. `reap-agents` reaps by age of last activity, on this machine only

- Class: wrong rule.
- Plan: line 218 ("`reap-agents` exits an idle agent with keys"); line 216 (`reap-agents` uses `allLanes`). `issues/U24.md` line 32 ("It covers every lane from `allLanes`. It exits an idle agent").
- Source: `src/command/reap_agents.rs` lines 10-23, 29-83, 86-118, 128-139; `src/cli.rs` lines 716-724 and 1339-1341; `src/state/store.rs` lines 1386-1391 (`load_reconciled_agents` keeps only local agents, through `split_remote`).
- What the source does:
  - It selects every agent, whatever its status, `working` included, whose `updated_ts.or(status_ts)` is at least `--hours` old. The default is 24, and the minimum is 1.
  - Without `--force` it prints `Would exit <pane> in <worktree> (<age>, <status>, <title>)` and `Run with -f/--force to exit these agents.`
  - With `--force` it sends `C-c` and polls 20 times, 100 ms apart, for the pane's foreground command to change or the pane to vanish. Then it does the same with `C-d`. Otherwise it fails with "agent did not exit after C-c and C-d".
  - Any failure exits 1 after the loop.
  - It reaps only agents on the local multiplexer instance. Remote agents are never reaped. It does reap agents that are not in any worktree.
- Smallest change: replace the clause on line 218 and `issues/U24.md` line 32 with:
  > `reap-agents` selects every lane whose agent's `activeAt` (else `changedAt`) is at least `--hours` old by the observation's `now`, whatever its status. It is a dry run without `--force`. With `--force` it sends `C-c`, waits up to 2 s for `status` to become null, then does the same with `C-d`. It leaves the session open.

  Then decide whether lanes on other hosts are reaped. Workrex reaps only local agents, so either limit `reap-agents` to `host: "local"` or list the wider reach as an expected difference.

### A17. `status` gives no pane title

- Class: shared shape (the `status` return type, typed by unit 1).
- Plan: line 134 (`{ state, updatedAt, app? }`).
- Source: `src/command/status.rs` lines 21-39 (JSON `title`, `updated_ts`, `agent_kind`), 110-136 (the `TITLE` column), 189-215; `src/command/reap_agents.rs` line 33; `src/state/store.rs` lines 1621-1625 (the live pane title wins).
- What the source does: the `status` table and JSON, and `reap-agents`' lines, show the pane title. The JSON also carries `updated_ts`, which is `activeAt` in A3.
- Smallest change: add `title?: string` to the observation, and define `app` as "the pane's foreground program". Both are in the sketch. A driver that has no title leaves it out, and `status` prints `-`, as Workrex does.

### A18. The fence and the launch share one whole-record file with the session

- Class: shared shape (`writeLane`, unit 8; writers 16, 17, 18, 23, and 26 run side by side in stage C).
- Plan: line 221 ("`send` writes the time into the Lane record as `sentAt`, with `writeLane`"); line 352 (`writeLane(io, lane: Lane)` writes the whole record); line 218 (`close` writes `session: null`).
- Source: `src/state/store.rs` lines 502-516 (sent fences in `sent/<pane>`, apart from agent state); `src/state/launched.rs` lines 5-7 and 91-99 (launch records in `launched/<pane>`); `src/remote/cache.rs` lines 316-320 (remote fences in `sent/<ws>.json`).
- What the source does: the fence and the launch each live in a file of their own, written only by the code that owns them. In `lane`, `send` would read the record, set `sentAt`, and write the record back whole. A `close`, `rename`, or `resurrect` that runs between that read and that write is undone: for example, a closed lane gets its old `session` back.
- Smallest change: keep the fence out of `lane.json`. Add an export to unit 8:
  ```ts
  readSent(io: Io, worktree: string): Promise<SentTurn | null>
  writeSent(io: Io, worktree: string, sent: SentTurn): Promise<void>   // sent.json beside lane.json, replaced in one step
  ```
  Then only `send` writes it, and only `wait` reads it. `launch` changes only together with `session`, so it can stay in `lane.json`.

### A19. The Rex driver's status rules are not in its issue

- Class: unit-local (unit 12; Rex is the parity reference for the other drivers).
- Issue: `issues/U12.md` lines 20-31 name no Workrex source for `status`.
- Source: `src/multiplexer/rex/status.rs` lines 15-27, 51-88, and 96-134.
- What the source does:
  - When a block has several program-status records, the most urgent decides: `blocked` > `working` > `error` > `done` > anything else. Among equals, the latest decides.
  - Only records owned by the foreground program count: the same pid, and the owner's name equals Rex's name for the foreground program or its command.
  - `updated_at` is RFC 3339 with an offset, truncated to whole seconds.
- Change: add to `issues/U12.md`: "`status` follows `src/multiplexer/rex/status.rs`: urgency order, foreground ownership, and seconds."

### A20. The tmux code unit 38 ports has no status at all

- Class: unit-local (unit 38). This also corrects review 7's citation.
- Issue: `issues/U38.md` line 22 ("`status` returns what the pane shows").
- Source: `plugins/pstack/skills/poteto-mode/scripts/pane-agent.mjs` lines 353-410 (`screenWatch`) and 412-479 (`tmuxMux`, which passes no `status`); `plugins/pstack/skills/poteto-mode/scripts/screen-classifier.mjs` lines 1-70.
- What the source does:
  - The tmux path learns turns from screen changes. A changed screen means the turn began. 15 s of quiet means rest. An optional classifier labels the screen, but it is a network call that needs an API key.
  - The `seenWorking` loop that review 7 cites (lines 268-293) is in `tuiosMux`, not in the tmux code.
- Change: say in `issues/U38.md` whether `status` may call the screen classifier, and what it returns without one: `unknown`, with `changedAt` null, so A4 never reports a stall for tmux. Say that the driver's file must state that tmux lanes never stall.

### A21. `send`'s order of checks, and the remote start-up wait

- Class: unit-local (unit 23, once A4 gives it `Lane.launch`).
- Source: `src/command/send.rs` lines 109-130 and 153-183; `src/remote/node/observe.rs` lines 36 and 690-716.
- What the source does: `send` checks the agent twice, once before it reads the input and once after (the input can block on standard input). The order is: shell in the foreground (5), then `waiting` (3), then with `--wait` no status (8). For a remote agent that has not reported yet, the node waits until 5 s after the agent's start before it types (`AGENT_STARTUP`), because "text typed before it reads its terminal can land unsubmitted". Local `send` has no such wait.
- Change: the `send` parity file states both. A uniform `lane` either applies the 5 s start-up wait from `lane.launch.at` to every host, or lists the difference.

### A22. `shell` in Workrex refuses a local worktree

- Class: wrong rule (an issue).
- Issue: `issues/U22.md` line 35 ("`shell` opens a plain shell in the lane's worktree, on the lane's host").
- Source: `src/command/shell.rs` lines 6-28; `src/cli.rs` lines 625-638.
- What the source does:
  - `shell` serves only remote workspaces. It refuses a local worktree: "'{name}' is a local worktree; `workrex shell` opens shells on remote servers. Use `cd "$(workrex path {name})"`".
  - It refuses a caller already inside the workspace's session on the server.
  - It has `--host`, which runs on the server even when the agent runs in a container.
- Change: either carry the refusal for a local lane, or list the local case as an expected difference. Give `--host` a verdict (`drop`, since it is about the sandbox).

### A23. `status` command details the issue leaves out

- Class: unit-local (unit 22).
- Source: `src/command/status.rs` lines 201-209, 322-333, 340-400, 418-437, 508-584, 580-584.
- What the source does:
  - Elapsed time runs from `status_ts`, else from the launch time.
  - A remote agent its host cannot reach shows `<status> (disconnected)`, from the last observation. An ended execution shows `exited (host rebooted)`.
  - With no names, in a repository and without `--all`, it covers that repository's worktrees only.
  - A name it cannot resolve is printed, and the command exits 1 after the table. In JSON it is listed in `target_errors`.
  - When nothing matches it prints `No active agents`.
- Change: the parity file covers each of these. `lane` has no cache of the last observation, so `(disconnected)` becomes the host-unreachable report from `allLanes` (an expected difference).

### A24. `capture` output rules

- Class: unit-local (unit 22).
- Source: `src/command/capture.rs` lines 7-40; `src/cli.rs` lines 641-650.
- What the source does: it strips ANSI codes, drops trailing blank lines, and prints the last `-n` lines (default 200). A failed capture is a plain error, exit 1. A missing agent is `agent_not_found`, exit 5.
- Change: state these in the parity file. `driver.capture` returns raw text, and the command trims it.

### A25. `wait` loop details

- Class: unit-local (unit 24).
- Source: `src/command/wait.rs` lines 124-142, 144-146, 233-246, 273-291.
- What the source does:
  - The timeout is checked before each pass, with `elapsed > timeout`.
  - A stall ends the wait only after the pass, so with `--any` a lane that reached the target in the same pass wins.
  - It polls every 2 s.
  - Its messages go to standard error: `<name>: <status> (<elapsed>)`, `Timeout waiting for: a, b`, `<name>: agent exited unexpectedly`, and the stall text that names `capture` and `send`.
- Change: the parity file states each of these.

### A26. `run`'s exit codes are not in the plan's table

- Class: unit-local (unit 23).
- Plan: lines 49-64 list `wait` and `send` only.
- Source: `src/command/run.rs` lines 41-42, 101-113, 142-147.
- What the source does: `run` exits with the command's own exit code (1 when the code is unknown), 124 on `--timeout`, and 5 when the worktree has no agent.
- Change: add `run` rows to the table, or leave them to its parity file.

## Not counted, noted for the author

- The `send` help text in Workrex (`src/cli.rs` lines 605-607) says an agent "that was not working must show activity within 5 seconds". The 5 s run from the first observation after the send, not from the send itself (`send.rs` lines 245 and 254). A4 and A12 use the source's timing.
- `wait` in Workrex accepts any git worktree name, even one with no agent and no record (`wait.rs` lines 26-43). `findLane` knows only lanes. That belongs to the lanes audit.

## Checked and found correct

- `EXIT` values match `AgentErrorKind::exit_code` exactly: 3, 4, 5, 6, 7, 8, 124 (`src/agent_error.rs` lines 37-47). `ErrorKind` has one kind for each.
- The `send` rows of the plan's exit-code table (3 to 8 and 124) match the source and `src/cli.rs` lines 585-590.
- `wait` 1 (timeout), 3 (the agent exited), and 4 (stalled) match `src/command/wait.rs` lines 141, 179 and 261, and 290.
- The 120 s lapse (`TurnFence::LAPSE`) and its comparison on the controller's clock (`sent_at` and `now` are both `cache::now()` on the controller).
- `send` writes the fence even without `--wait` (`send.rs` lines 86-98), as the plan's `send` rule implies.
- `wait` takes one or more names, with `--any` and `--timeout`; `--status` defaults to `done` and accepts `working`, `waiting`, `done` (`src/cli.rs` lines 672-688; `wait.rs` lines 65-75).
- `reap-agents` exits the agent with keys and leaves the pane open (`reap_agents.rs` lines 86-102). The plan's "leaves its session" is right.
- `run` refuses a lane on another host (`reject_remote("run", ...)`, `src/cli.rs` line 1336).
- Review 7, finding 1: its source citations (`send.rs` 79-89, `sent.rs` 17-25 and 32-43, `observe.rs` 218-220, 258-261, 281) and its account of the issues for units 12 to 14 and 38 are correct. Its `pane-agent.mjs` citation points at the tuios code (A20).
- Review 7, finding 2: the citations (`types.rs` 133-158, `wait.rs` 283-288 and 339-351, `launched.rs` 283, `send.rs` 18 and 232-261, `mod.rs` 984) are correct. A4 adds `at_shell`, the hooks-installed condition, and that a stall applies only before the first status.
- The review's note on `reap-agents` age (`updated_ts.or(status_ts)`, `reap_agents.rs` line 129) is correct. A3 and A16 take it further.
