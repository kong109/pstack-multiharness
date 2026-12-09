import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../plugins/pstack/skills/lane/scripts/lib/cli.mjs";
import {
  WAIT_CLOCK,
  createInitialState,
  decide,
  runWait,
  step,
} from "../plugins/pstack/skills/lane/scripts/lib/commands/wait.mjs";
import { defaultContext } from "../plugins/pstack/skills/lane/scripts/lib/context.mjs";
import { createTestDriver } from "../plugins/pstack/skills/lane/scripts/lib/drivers/test.mjs";
import { createDriver as createTmuxDriver } from "../plugins/pstack/skills/lane/scripts/lib/drivers/tmux.mjs";
import { LaneError } from "../plugins/pstack/skills/lane/scripts/lib/errors.mjs";
import { writeLane, writePointer, writeSent } from "../plugins/pstack/skills/lane/scripts/lib/lanes.mjs";
import { POLL_INTERVAL_MS } from "../plugins/pstack/skills/lane/scripts/lib/status.mjs";

const ORDER_T0_MS = Date.parse("2026-06-01T12:00:00.000Z");

/**
 * @template {{ id: string, after?: string[] }} T
 * @param {T[]} nodes
 * @returns {T[][]}
 */
function allCausalOrders(nodes) {
  /** @type {Map<string, T>} */
  const byId = new Map(nodes.map((n) => [n.id, n]));
  /** @type {T[][]} */
  const results = [];
  /** @type {Set<string>} */
  const chosen = new Set();
  /** @type {T[]} */
  const path = [];

  function backtrack() {
    if (path.length === nodes.length) {
      results.push([...path]);
      return;
    }
    for (const node of nodes) {
      if (chosen.has(node.id)) continue;
      const deps = node.after ?? [];
      let ready = true;
      for (const dep of deps) {
        if (!byId.has(dep)) {
          throw new Error(`unknown causal dependency "${dep}" on node "${node.id}"`);
        }
        if (!chosen.has(dep)) {
          ready = false;
          break;
        }
      }
      if (!ready) continue;
      chosen.add(node.id);
      path.push(node);
      backtrack();
      path.pop();
      chosen.delete(node.id);
    }
  }

  backtrack();
  return results;
}

/**
 * @template T
 * @param {T} value
 * @returns {T}
 */
function deepFreeze(value) {
  if (value !== null && typeof value === "object") {
    Object.freeze(value);
    for (const key of Object.keys(value)) {
      deepFreeze(/** @type {Record<string, unknown>} */ (value)[key]);
    }
  }
  return value;
}

/**
 * @param {string} state
 * @param {number} wallMs
 * @param {{ changedAt?: string | null, activeAt?: string | null }} [extra]
 */
function makeObs(state, wallMs, extra = {}) {
  const iso = new Date(wallMs).toISOString();
  return {
    state,
    changedAt: extra.changedAt !== undefined ? extra.changedAt : iso,
    activeAt: extra.activeAt !== undefined ? extra.activeAt : iso,
    now: iso,
  };
}

/**
 * @param {{
 *   config: Parameters<typeof createInitialState>[0],
 *   nodes: Array<{
 *     id: string,
 *     after?: string[],
 *     build: (ctx: {
 *       state: ReturnType<typeof createInitialState>,
 *       cmdsByNode: Map<string, any[]>,
 *       allCommands: any[],
 *       lastPollSeq: (laneIndex: number, fromNode?: string) => number | null,
 *       lastInspectCmd: (laneIndex: number, fromNode?: string) => any | null,
 *       lastFenceCmd: (laneIndex: number, fromNode?: string) => any | null,
 *     }) => any | null,
 *   }>,
 *   assertOrder: (run: {
 *     orderIds: string[],
 *     state: ReturnType<typeof createInitialState>,
 *     allCommands: any[],
 *     exitCode: number | null,
 *     stderr: string,
 *     pollRoundCount: number,
 *   }) => void,
 * }} scenario
 */
function runAllCausalOrders(scenario) {
  const orders = allCausalOrders(scenario.nodes);
  expect(orders.length).toBeGreaterThan(0);

  for (const order of orders) {
    const orderIds = order.map((n) => n.id);
    let state = deepFreeze(createInitialState(scenario.config));
    /** @type {Map<string, any[]>} */
    const cmdsByNode = new Map();
    /** @type {any[]} */
    const allCommands = [];
    /** @type {number[]} */
    const pollRoundTimes = [];
    let exitSeen = false;
    /** @type {number | null} */
    let exitCode = null;
    let stderr = "";

    const findCmd = (predicate, fromNode) => {
      const source = fromNode !== undefined ? (cmdsByNode.get(fromNode) ?? []) : allCommands;
      for (let i = source.length - 1; i >= 0; i--) {
        if (predicate(source[i])) return source[i];
      }
      return null;
    };

    const ctx = {
      get state() {
        return state;
      },
      cmdsByNode,
      allCommands,
      lastPollSeq(laneIndex, fromNode) {
        const cmd = findCmd(
          (c) => c.type === "start_poll_round" && c.lanes.some((l) => l.laneIndex === laneIndex),
          fromNode,
        );
        if (!cmd) return null;
        return cmd.lanes.find((l) => l.laneIndex === laneIndex)?.seq ?? null;
      },
      lastInspectCmd(laneIndex, fromNode) {
        return findCmd((c) => c.type === "inspect_path" && c.laneIndex === laneIndex, fromNode);
      },
      lastConfirmCmd(laneIndex, fromNode) {
        return findCmd((c) => c.type === "confirm_status" && c.laneIndex === laneIndex, fromNode);
      },
      lastFenceCmd(laneIndex, fromNode) {
        return findCmd((c) => c.type === "read_fence" && c.laneIndex === laneIndex, fromNode);
      },
    };

    for (const node of order) {
      const event = node.build(ctx);
      if (event === null) {
        cmdsByNode.set(node.id, []);
        continue;
      }

      const prevState = state;
      const result = step(prevState, event);
      const nextState = deepFreeze(result.state);
      const commands = result.commands;

      if (exitSeen) {
        expect(commands, `order ${orderIds.join(" -> ")} emitted commands after exit`).toEqual([]);
      }

      for (let i = 0; i < commands.length; i++) {
        const cmd = commands[i];
        if (exitSeen) {
          throw new Error(`order ${orderIds.join(" -> ")}: command ${cmd.type} emitted after exit`);
        }
        if (cmd.type === "print") {
          stderr += cmd.text;
        }
        if (cmd.type === "start_poll_round") {
          if (pollRoundTimes.length > 0) {
            const gap = cmd.monoNowMs - pollRoundTimes[pollRoundTimes.length - 1];
            expect(
              gap,
              `order ${orderIds.join(" -> ")}: poll gap ${gap}ms < ${POLL_INTERVAL_MS.wait}ms`,
            ).toBeGreaterThanOrEqual(POLL_INTERVAL_MS.wait);
          }
          pollRoundTimes.push(cmd.monoNowMs);
        }
        if (cmd.type === "exit") {
          exitSeen = true;
          exitCode = cmd.code;
          expect(i, `order ${orderIds.join(" -> ")}: exit must be final command`).toBe(commands.length - 1);

          if (nextState.any && !nextState.timedOut && cmd.code === 3) {
            const pendingInspectOrLookup = nextState.lanes.some(
              (l) =>
                l.phase !== "reached" &&
                l.phase !== "exited" &&
                ((l.inspectInFlightSeq !== null && l.inspectInFlightSeq >= l.lastNonNullSeq) ||
                  (l.confirmInFlightSeq !== null && l.confirmInFlightSeq >= l.lastNonNullSeq) ||
                  (l.lookupInFlightSeq !== null && l.lookupInFlightSeq >= l.lastNonNullSeq && !l.seenAgent)),
            );
            expect(
              pendingInspectOrLookup,
              `order ${orderIds.join(" -> ")}: exited with code 3 under --any while sibling inspect/confirm/lookup was pending`,
            ).toBe(false);
          }
        }
      }

      for (let i = 0; i < prevState.lanes.length; i++) {
        const prevLane = prevState.lanes[i];
        const nextLane = nextState.lanes[i];
        if (prevLane.phase === "reached") {
          expect(nextLane.phase, `order ${orderIds.join(" -> ")}: lane ${prevLane.name} left reached`).toBe("reached");
          expect(nextLane.reachedLabel).toBe(prevLane.reachedLabel);
        }
      }
      if (
        event.type === "status_result" &&
        typeof event.seq === "number" &&
        event.seq < prevState.lanes[event.laneIndex].lastSeq
      ) {
        const prevLane = prevState.lanes[event.laneIndex];
        const nextLane = nextState.lanes[event.laneIndex];
        expect(nextLane.phase, `order ${orderIds.join(" -> ")}: stale ${event.type} changed phase`).toBe(prevLane.phase);
        expect(nextLane.lastSeq).toBe(prevLane.lastSeq);
        expect(nextLane.seenAgent).toBe(prevLane.seenAgent);
        expect(nextLane.reachedLabel).toBe(prevLane.reachedLabel);
      }
      if (
        (event.type === "inspect_result" || event.type === "lane_lookup") &&
        typeof event.seq === "number" &&
        event.seq < prevState.lanes[event.laneIndex].lastNonNullSeq
      ) {
        const prevLane = prevState.lanes[event.laneIndex];
        const nextLane = nextState.lanes[event.laneIndex];
        expect(nextLane.phase, `order ${orderIds.join(" -> ")}: stale ${event.type} changed phase`).toBe(prevLane.phase);
        expect(nextLane.lastSeq).toBe(prevLane.lastSeq);
        expect(nextLane.seenAgent).toBe(prevLane.seenAgent);
        expect(nextLane.reachedLabel).toBe(prevLane.reachedLabel);
      }
      if (event.type === "status_batch") {
        for (const item of event.items) {
          const prevLane = prevState.lanes[item.laneIndex];
          if (item.seq < prevLane.lastSeq) {
            const nextLane = nextState.lanes[item.laneIndex];
            expect(nextLane.phase, `order ${orderIds.join(" -> ")}: stale batch item changed phase`).toBe(prevLane.phase);
            expect(nextLane.lastSeq).toBe(prevLane.lastSeq);
            expect(nextLane.seenAgent).toBe(prevLane.seenAgent);
            expect(nextLane.reachedLabel).toBe(prevLane.reachedLabel);
          }
        }
      }

      cmdsByNode.set(node.id, commands);
      allCommands.push(...commands);
      state = nextState;
    }

    scenario.assertOrder({
      orderIds,
      state,
      allCommands,
      exitCode,
      stderr,
      pollRoundCount: pollRoundTimes.length,
    });
  }
}

describe("lane wait state machine (exhaustive causal orderings and invariants)", () => {
  test("decide() enforces exact exit precedence and waits only for relevant in-flight work", () => {
    const base = createInitialState({
      targetStatus: "done",
      any: true,
      timeoutMs: 5000,
      startWallMs: ORDER_T0_MS,
      lanes: [
        { name: "a", session: "sa" },
        { name: "b", session: "sb" },
      ],
    });
    expect(decide(base)).toBeNull();

    const reachedBeatsAll = {
      ...base,
      lanes: [
        { ...base.lanes[0], phase: "exited" },
        { ...base.lanes[1], phase: "reached", reachedLabel: "done" },
      ],
    };
    expect(decide(reachedBeatsAll)).toEqual({ code: 0, reason: "reached" });

    const exitedBeatsStalledAndTimeout = {
      ...base,
      timedOut: true,
      lanes: [
        { ...base.lanes[0], phase: "stalled" },
        { ...base.lanes[1], phase: "exited" },
      ],
    };
    expect(decide(exitedBeatsStalledAndTimeout)).toEqual({ code: 3, reason: "exited", lane: "b" });

    const stalledBeatsTimeout = {
      ...base,
      timedOut: true,
      lanes: [
        { ...base.lanes[0], phase: "stalled" },
        { ...base.lanes[1], phase: "watching", pollInFlightSeq: 1, lastSeq: 0 },
      ],
    };
    expect(decide(stalledBeatsTimeout)).toEqual({ code: 4, reason: "stalled", lane: "a" });

    const anyExitedWaitsForInspect = {
      ...base,
      lanes: [
        { ...base.lanes[0], phase: "exited" },
        { ...base.lanes[1], phase: "inspect_gone", inspectInFlightSeq: 3, lastSeq: 5, lastNonNullSeq: 2 },
      ],
    };
    expect(decide(anyExitedWaitsForInspect)).toBeNull();

    const allExitedWaitsForEarlier = {
      ...base,
      any: false,
      lanes: [
        { ...base.lanes[0], phase: "inspect_gone", inspectInFlightSeq: 3, lastSeq: 2 },
        { ...base.lanes[1], phase: "exited" },
      ],
    };
    expect(decide(allExitedWaitsForEarlier)).toBeNull();

    const allExitedDoesNotWaitForLater = {
      ...base,
      any: false,
      lanes: [
        { ...base.lanes[0], phase: "exited" },
        { ...base.lanes[1], phase: "inspect_gone", inspectInFlightSeq: 3, lastSeq: 2 },
      ],
    };
    expect(decide(allExitedDoesNotWaitForLater)).toEqual({ code: 3, reason: "exited", lane: "a" });

    const zeroTimeoutBusy = {
      ...base,
      timeoutMs: 0,
      roundCount: 1,
      lanes: [
        { ...base.lanes[0], phase: "watching", fenceInFlight: true },
        { ...base.lanes[1], phase: "watching" },
      ],
    };
    expect(decide(zeroTimeoutBusy)).toBeNull();
    const zeroTimeoutDone = {
      ...zeroTimeoutBusy,
      lanes: [
        { ...base.lanes[0], phase: "watching", fenceInFlight: false },
        { ...base.lanes[1], phase: "watching" },
      ],
    };
    expect(decide(zeroTimeoutDone)).toEqual({ code: 1, reason: "timeout", remaining: ["a", "b"] });
  });

  test("R1#1: preserves seenAgent across sibling merges, enforces >=2s pacing, and retries failed inspectPath", () => {
    runAllCausalOrders({
      config: {
        targetStatus: "done",
        any: false,
        timeoutMs: 5000,
        startWallMs: ORDER_T0_MS,
        lanes: [
          { name: "b", session: "sb" },
          { name: "a", session: "sa" },
        ],
      },
      nodes: [
        {
          id: "tick0",
          build: () => ({ type: "tick", monoNowMs: 0, wallNowMs: ORDER_T0_MS }),
        },
        {
          id: "fenceB",
          after: ["tick0"],
          build: (ctx) => ({
            type: "fence_result",
            laneIndex: 0,
            watchGen: ctx.lastFenceCmd(0, "tick0")?.watchGen ?? 0,
            ok: true,
            fence: null,
            wallNowMs: ORDER_T0_MS,
          }),
        },
        {
          id: "fenceA",
          after: ["tick0"],
          build: (ctx) => ({
            type: "fence_result",
            laneIndex: 1,
            watchGen: ctx.lastFenceCmd(1, "tick0")?.watchGen ?? 0,
            ok: true,
            fence: null,
            wallNowMs: ORDER_T0_MS,
          }),
        },
        {
          id: "batch0",
          after: ["tick0"],
          build: (ctx) => ({
            type: "status_batch",
            items: [
              { laneIndex: 0, seq: ctx.lastPollSeq(0, "tick0"), ok: true, seen: makeObs("working", ORDER_T0_MS) },
              { laneIndex: 1, seq: ctx.lastPollSeq(1, "tick0"), ok: true, seen: makeObs("working", ORDER_T0_MS) },
            ],
            wallNowMs: ORDER_T0_MS,
          }),
        },
        {
          id: "watchNullB",
          after: ["batch0"],
          build: (ctx) => ({ type: "watch", laneIndex: 0, watchGen: ctx.state.lanes[0].watchGen, seen: null, wallNowMs: ORDER_T0_MS + 1000 }),
        },
        {
          id: "confirmNullB",
          after: ["watchNullB"],
          build: (ctx) => {
            const cmd = ctx.lastConfirmCmd(0, "watchNullB");
            if (!cmd) return null;
            return { type: "confirm_result", laneIndex: 0, seq: cmd.seq, ok: true, seen: null, wallNowMs: ORDER_T0_MS + 1000 };
          },
        },
        {
          id: "inspectB",
          after: ["confirmNullB"],
          build: (ctx) => {
            const cmd = ctx.lastInspectCmd(0, "confirmNullB") ?? ctx.lastInspectCmd(0, "watchNullB");
            if (!cmd) return null;
            return {
              type: "inspect_result",
              laneIndex: 0,
              seq: cmd.seq,
              reason: cmd.reason,
              ok: true,
              result: "missing",
              wallNowMs: ORDER_T0_MS + 1000,
            };
          },
        },
        {
          id: "watchNullA",
          after: ["batch0"],
          build: (ctx) => ({ type: "watch", laneIndex: 1, watchGen: ctx.state.lanes[1].watchGen, seen: null, wallNowMs: ORDER_T0_MS + 1000 }),
        },
        {
          id: "confirmNullA",
          after: ["watchNullA"],
          build: (ctx) => {
            const cmd = ctx.lastConfirmCmd(1, "watchNullA");
            if (!cmd) return null;
            return { type: "confirm_result", laneIndex: 1, seq: cmd.seq, ok: true, seen: null, wallNowMs: ORDER_T0_MS + 1000 };
          },
        },
        {
          id: "inspectA",
          after: ["confirmNullA"],
          build: (ctx) => {
            const cmd = ctx.lastInspectCmd(1, "confirmNullA") ?? ctx.lastInspectCmd(1, "watchNullA");
            if (!cmd) return null;
            return {
              type: "inspect_result",
              laneIndex: 1,
              seq: cmd.seq,
              reason: cmd.reason,
              ok: true,
              result: "exists",
              wallNowMs: ORDER_T0_MS + 1000,
            };
          },
        },
      ],
      assertOrder: ({ exitCode, stderr }) => {
        expect(exitCode).toBe(3);
        expect(stderr).toContain("a: agent exited unexpectedly\n");
      },
    });

    runAllCausalOrders({
      config: {
        targetStatus: "done",
        any: false,
        timeoutMs: 5000,
        startWallMs: ORDER_T0_MS,
        lanes: [{ name: "flaky", session: "sf" }],
      },
      nodes: [
        { id: "tick0", build: () => ({ type: "tick", monoNowMs: 0, wallNowMs: ORDER_T0_MS }) },
        {
          id: "fence0",
          after: ["tick0"],
          build: () => ({ type: "fence_result", laneIndex: 0, watchGen: 0, ok: true, fence: null, wallNowMs: ORDER_T0_MS }),
        },
        {
          id: "poll0",
          after: ["tick0"],
          build: (ctx) => ({
            type: "status_result",
            laneIndex: 0,
            seq: ctx.lastPollSeq(0, "tick0"),
            ok: true,
            seen: makeObs("working", ORDER_T0_MS),
            wallNowMs: ORDER_T0_MS,
          }),
        },
        {
          id: "watchNull",
          after: ["poll0"],
          build: (ctx) => ({ type: "watch", laneIndex: 0, watchGen: ctx.state.lanes[0].watchGen, seen: null, wallNowMs: ORDER_T0_MS + 100 }),
        },
        {
          id: "confirmNull",
          after: ["watchNull"],
          build: (ctx) => {
            const cmd = ctx.lastConfirmCmd(0, "watchNull");
            if (!cmd) return null;
            return { type: "confirm_result", laneIndex: 0, seq: cmd.seq, ok: true, seen: null, wallNowMs: ORDER_T0_MS + 110 };
          },
        },
        {
          id: "inspectFail",
          after: ["confirmNull"],
          build: (ctx) => {
            const cmd = ctx.lastInspectCmd(0, "confirmNull") ?? ctx.lastInspectCmd(0, "watchNull");
            return {
              type: "inspect_result",
              laneIndex: 0,
              seq: cmd.seq,
              reason: cmd.reason,
              ok: false,
              wallNowMs: ORDER_T0_MS + 150,
            };
          },
        },
        {
          id: "earlyTick",
          after: ["inspectFail"],
          build: () => ({ type: "tick", monoNowMs: 1500, wallNowMs: ORDER_T0_MS + 1500 }),
        },
        {
          id: "tick1",
          after: ["earlyTick"],
          build: () => ({ type: "tick", monoNowMs: 2000, wallNowMs: ORDER_T0_MS + 2000 }),
        },
        {
          id: "poll1Fail",
          after: ["tick1"],
          build: (ctx) => ({
            type: "status_result",
            laneIndex: 0,
            seq: ctx.lastPollSeq(0, "tick1"),
            ok: false,
            wallNowMs: ORDER_T0_MS + 2050,
          }),
        },
        {
          id: "inspectRetryOk",
          after: ["poll1Fail"],
          build: (ctx) => {
            const cmd = ctx.lastInspectCmd(0, "poll1Fail");
            return {
              type: "inspect_result",
              laneIndex: 0,
              seq: cmd.seq,
              reason: cmd.reason,
              ok: true,
              result: "exists",
              wallNowMs: ORDER_T0_MS + 2100,
            };
          },
        },
      ],
      assertOrder: ({ exitCode, stderr, pollRoundCount }) => {
        expect(exitCode).toBe(3);
        expect(pollRoundCount).toBe(2);
        expect(stderr).toBe("flaky: agent exited unexpectedly\n");
      },
    });
  });

  test("R1#2 & R3#1: --any with exited lane A + concurrently merging lane B returns exit 0 across every order", () => {
    runAllCausalOrders({
      config: {
        targetStatus: "done",
        any: true,
        timeoutMs: 5000,
        startWallMs: ORDER_T0_MS,
        lanes: [
          { name: "alpha", session: "sa" },
          { name: "beta", session: "sb" },
        ],
      },
      nodes: [
        { id: "tick0", build: () => ({ type: "tick", monoNowMs: 0, wallNowMs: ORDER_T0_MS }) },
        {
          id: "fenceA",
          after: ["tick0"],
          build: () => ({ type: "fence_result", laneIndex: 0, watchGen: 0, ok: true, fence: null, wallNowMs: ORDER_T0_MS }),
        },
        {
          id: "fenceB",
          after: ["tick0"],
          build: () => ({ type: "fence_result", laneIndex: 1, watchGen: 0, ok: true, fence: null, wallNowMs: ORDER_T0_MS }),
        },
        {
          id: "batch0",
          after: ["tick0"],
          build: (ctx) => ({
            type: "status_batch",
            items: [
              { laneIndex: 0, seq: ctx.lastPollSeq(0, "tick0"), ok: true, seen: makeObs("working", ORDER_T0_MS) },
              { laneIndex: 1, seq: ctx.lastPollSeq(1, "tick0"), ok: true, seen: makeObs("working", ORDER_T0_MS) },
            ],
            wallNowMs: ORDER_T0_MS,
          }),
        },
        { id: "tick1", after: ["batch0"], build: () => ({ type: "tick", monoNowMs: 2000, wallNowMs: ORDER_T0_MS + 2000 }) },
        {
          id: "batchGone",
          after: ["tick1"],
          build: (ctx) => ({
            type: "status_batch",
            items: [
              { laneIndex: 0, seq: ctx.lastPollSeq(0, "tick1"), ok: true, seen: null },
              { laneIndex: 1, seq: ctx.lastPollSeq(1, "tick1"), ok: true, seen: null },
            ],
            wallNowMs: ORDER_T0_MS + 2000,
          }),
        },
        {
          id: "inspectA",
          after: ["batchGone"],
          build: (ctx) => {
            const cmd = ctx.lastInspectCmd(0, "batchGone");
            if (!cmd) return null;
            return {
              type: "inspect_result",
              laneIndex: 0,
              seq: cmd.seq,
              reason: cmd.reason,
              ok: true,
              result: "exists",
              wallNowMs: ORDER_T0_MS + 2010,
            };
          },
        },
        {
          id: "inspectB",
          after: ["batchGone"],
          build: (ctx) => {
            const cmd = ctx.lastInspectCmd(1, "batchGone");
            if (!cmd) return null;
            return {
              type: "inspect_result",
              laneIndex: 1,
              seq: cmd.seq,
              reason: cmd.reason,
              ok: true,
              result: "missing",
              wallNowMs: ORDER_T0_MS + 2020,
            };
          },
        },
      ],
      assertOrder: ({ exitCode, stderr }) => {
        expect(exitCode).toBe(0);
        expect(stderr).toBe("beta: merged (2s)\n");
      },
    });

    runAllCausalOrders({
      config: {
        targetStatus: "done",
        any: true,
        timeoutMs: 5000,
        startWallMs: ORDER_T0_MS,
        lanes: [
          { name: "alpha", session: "sa" },
          { name: "beta", session: "sb" },
        ],
      },
      nodes: [
        { id: "tick0", build: () => ({ type: "tick", monoNowMs: 0, wallNowMs: ORDER_T0_MS }) },
        {
          id: "seenBoth",
          after: ["tick0"],
          build: (ctx) => ({
            type: "status_batch",
            items: [
              { laneIndex: 0, seq: ctx.lastPollSeq(0, "tick0"), ok: true, seen: makeObs("working", ORDER_T0_MS) },
              { laneIndex: 1, seq: ctx.lastPollSeq(1, "tick0"), ok: true, seen: makeObs("working", ORDER_T0_MS) },
            ],
            wallNowMs: ORDER_T0_MS,
          }),
        },
        {
          id: "watchNullA",
          after: ["seenBoth"],
          build: (ctx) => ({ type: "watch", laneIndex: 0, watchGen: ctx.state.lanes[0].watchGen, seen: null, wallNowMs: ORDER_T0_MS + 1000 }),
        },
        {
          id: "watchNullB",
          after: ["seenBoth"],
          build: (ctx) => ({ type: "watch", laneIndex: 1, watchGen: ctx.state.lanes[1].watchGen, seen: null, wallNowMs: ORDER_T0_MS + 1000 }),
        },
        {
          id: "confirmNullA",
          after: ["watchNullA", "watchNullB"],
          build: (ctx) => {
            const cmd = ctx.lastConfirmCmd(0, "watchNullA");
            if (!cmd) return null;
            return { type: "confirm_result", laneIndex: 0, seq: cmd.seq, ok: true, seen: null, wallNowMs: ORDER_T0_MS + 1005 };
          },
        },
        {
          id: "confirmNullB",
          after: ["watchNullA", "watchNullB"],
          build: (ctx) => {
            const cmd = ctx.lastConfirmCmd(1, "watchNullB");
            if (!cmd) return null;
            return { type: "confirm_result", laneIndex: 1, seq: cmd.seq, ok: true, seen: null, wallNowMs: ORDER_T0_MS + 1005 };
          },
        },
        {
          id: "inspectA",
          after: ["confirmNullA", "confirmNullB"],
          build: (ctx) => {
            const cmd = ctx.lastInspectCmd(0, "confirmNullA") ?? ctx.lastInspectCmd(0, "watchNullA");
            if (!cmd) return null;
            return {
              type: "inspect_result",
              laneIndex: 0,
              seq: cmd.seq,
              reason: cmd.reason,
              ok: true,
              result: "exists",
              wallNowMs: ORDER_T0_MS + 1010,
            };
          },
        },
        {
          id: "inspectB",
          after: ["confirmNullA", "confirmNullB"],
          build: (ctx) => {
            const cmd = ctx.lastInspectCmd(1, "confirmNullB") ?? ctx.lastInspectCmd(1, "watchNullB");
            if (!cmd) return null;
            return {
              type: "inspect_result",
              laneIndex: 1,
              seq: cmd.seq,
              reason: cmd.reason,
              ok: true,
              result: "missing",
              wallNowMs: ORDER_T0_MS + 1020,
            };
          },
        },
      ],
      assertOrder: ({ exitCode, stderr }) => {
        expect(exitCode).toBe(0);
        expect(stderr).toBe("beta: merged (1s)\n");
      },
    });
  });

  test("R1#3: attached lane with initial status:null detects worktree removal or session replacement", () => {
    runAllCausalOrders({
      config: {
        targetStatus: "done",
        any: false,
        timeoutMs: 5000,
        startWallMs: ORDER_T0_MS,
        lanes: [{ name: "wt-rm", session: "s1" }],
      },
      nodes: [
        { id: "tick0", build: () => ({ type: "tick", monoNowMs: 0, wallNowMs: ORDER_T0_MS }) },
        {
          id: "fence0",
          after: ["tick0"],
          build: () => ({ type: "fence_result", laneIndex: 0, watchGen: 0, ok: true, fence: null, wallNowMs: ORDER_T0_MS }),
        },
        {
          id: "pollNull",
          after: ["tick0"],
          build: (ctx) => ({
            type: "status_result",
            laneIndex: 0,
            seq: ctx.lastPollSeq(0, "tick0"),
            ok: true,
            seen: null,
            wallNowMs: ORDER_T0_MS,
          }),
        },
        {
          id: "lookupMissing",
          after: ["pollNull"],
          build: () => ({
            type: "lane_lookup",
            laneIndex: 0,
            reason: "unseen_null",
            ok: true,
            lane: null,
            wallNowMs: ORDER_T0_MS + 1000,
          }),
        },
        {
          id: "inspectMissing",
          after: ["lookupMissing"],
          build: (ctx) => {
            const cmd = ctx.lastInspectCmd(0, "lookupMissing");
            return {
              type: "inspect_result",
              laneIndex: 0,
              seq: cmd.seq,
              reason: cmd.reason,
              ok: true,
              result: "missing",
              wallNowMs: ORDER_T0_MS + 1000,
            };
          },
        },
      ],
      assertOrder: ({ exitCode, stderr }) => {
        expect(exitCode).toBe(0);
        expect(stderr).toBe("wt-rm: merged (1s)\n");
      },
    });

    runAllCausalOrders({
      config: {
        targetStatus: "done",
        any: false,
        timeoutMs: 6000,
        startWallMs: ORDER_T0_MS,
        lanes: [{ name: "wt-rep", session: "s-old", host: "local", mux: "rex", worktree: "/wt/rep" }],
      },
      nodes: [
        { id: "tick0", build: () => ({ type: "tick", monoNowMs: 0, wallNowMs: ORDER_T0_MS }) },
        {
          id: "pollNull",
          after: ["tick0"],
          build: (ctx) => ({
            type: "status_result",
            laneIndex: 0,
            seq: ctx.lastPollSeq(0, "tick0"),
            ok: true,
            seen: null,
            wallNowMs: ORDER_T0_MS,
          }),
        },
        {
          id: "lookupReplaced",
          after: ["pollNull"],
          build: () => ({
            type: "lane_lookup",
            laneIndex: 0,
            reason: "unseen_null",
            ok: true,
            lane: {
              handle: "wt-rep",
              host: "local",
              mux: "rex",
              worktree: "/wt/rep",
              session: "s-new",
              launch: null,
            },
            wallNowMs: ORDER_T0_MS + 500,
          }),
        },
        {
          id: "staleOldFence",
          after: ["lookupReplaced"],
          build: () => ({
            type: "fence_result",
            laneIndex: 0,
            watchGen: 0,
            ok: true,
            fence: { at: new Date(ORDER_T0_MS).toISOString(), state: "done", changedAt: new Date(ORDER_T0_MS + 10_000).toISOString() },
            wallNowMs: ORDER_T0_MS + 600,
          }),
        },
        {
          id: "newFence",
          after: ["lookupReplaced"],
          build: (ctx) => ({
            type: "fence_result",
            laneIndex: 0,
            watchGen: ctx.lastFenceCmd(0, "lookupReplaced")?.watchGen ?? 1,
            ok: true,
            fence: null,
            wallNowMs: ORDER_T0_MS + 600,
          }),
        },
        { id: "tick1", after: ["lookupReplaced"], build: () => ({ type: "tick", monoNowMs: 2000, wallNowMs: ORDER_T0_MS + 2000 }) },
        {
          id: "pollNewDone",
          after: ["tick1"],
          build: (ctx) => ({
            type: "status_result",
            laneIndex: 0,
            seq: ctx.lastPollSeq(0, "tick1"),
            ok: true,
            seen: makeObs("done", ORDER_T0_MS + 2000),
            wallNowMs: ORDER_T0_MS + 2000,
          }),
        },
      ],
      assertOrder: ({ exitCode, stderr }) => {
        expect(exitCode).toBe(0);
        expect(stderr).toContain("wt-rep: done");
      },
    });
  });

  test("R1#4: unattached lane attaching mid-wait honors sent.json fence and launch stall", () => {
    runAllCausalOrders({
      config: {
        targetStatus: "done",
        any: false,
        timeoutMs: 3000,
        startWallMs: ORDER_T0_MS,
        lanes: [{ name: "att-fence", session: null }],
      },
      nodes: [
        { id: "tick0", build: () => ({ type: "tick", monoNowMs: 0, wallNowMs: ORDER_T0_MS }) },
        {
          id: "attach",
          after: ["tick0"],
          build: () => ({
            type: "lane_lookup",
            laneIndex: 0,
            reason: "unattached",
            ok: true,
            lane: { handle: "att-fence", host: "local", mux: "rex", worktree: "/wt/att-fence", session: "s1", launch: null },
            wallNowMs: ORDER_T0_MS + 100,
          }),
        },
        {
          id: "fenceLoaded",
          after: ["attach"],
          build: (ctx) => ({
            type: "fence_result",
            laneIndex: 0,
            watchGen: ctx.lastFenceCmd(0, "attach")?.watchGen ?? 1,
            ok: true,
            fence: { at: new Date(ORDER_T0_MS).toISOString(), state: "done", changedAt: new Date(ORDER_T0_MS).toISOString() },
            wallNowMs: ORDER_T0_MS + 150,
          }),
        },
        { id: "tick1", after: ["attach"], build: () => ({ type: "tick", monoNowMs: 2000, wallNowMs: ORDER_T0_MS + 2000 }) },
        {
          id: "pollStaleDone",
          after: ["tick1"],
          build: (ctx) => ({
            type: "status_result",
            laneIndex: 0,
            seq: ctx.lastPollSeq(0, "tick1"),
            ok: true,
            seen: makeObs("done", ORDER_T0_MS, { changedAt: new Date(ORDER_T0_MS).toISOString() }),
            wallNowMs: ORDER_T0_MS + 2000,
          }),
        },
        {
          id: "deadline",
          after: ["fenceLoaded", "pollStaleDone"],
          build: () => ({ type: "deadline", monoNowMs: 3000, wallNowMs: ORDER_T0_MS + 3000 }),
        },
      ],
      assertOrder: ({ exitCode, stderr }) => {
        expect(exitCode).toBe(1);
        expect(stderr).toBe("Timeout waiting for: att-fence\n");
      },
    });

    runAllCausalOrders({
      config: {
        targetStatus: "done",
        any: false,
        timeoutMs: 5000,
        startWallMs: ORDER_T0_MS,
        lanes: [{ name: "att-stall", session: null }],
      },
      nodes: [
        { id: "tick0", build: () => ({ type: "tick", monoNowMs: 0, wallNowMs: ORDER_T0_MS }) },
        {
          id: "attach",
          after: ["tick0"],
          build: () => ({
            type: "lane_lookup",
            laneIndex: 0,
            reason: "unattached",
            ok: true,
            lane: {
              handle: "att-stall",
              host: "local",
              mux: "rex",
              worktree: "/wt/att-stall",
              session: "s-stall",
              launch: { at: new Date(ORDER_T0_MS - 35_000).toISOString(), prompted: true },
            },
            wallNowMs: ORDER_T0_MS + 100,
          }),
        },
        {
          id: "fenceLoaded",
          after: ["attach"],
          build: (ctx) => ({
            type: "fence_result",
            laneIndex: 0,
            watchGen: ctx.lastFenceCmd(0, "attach")?.watchGen ?? 1,
            ok: true,
            fence: null,
            wallNowMs: ORDER_T0_MS + 150,
          }),
        },
        { id: "tick1", after: ["attach"], build: () => ({ type: "tick", monoNowMs: 2000, wallNowMs: ORDER_T0_MS + 2000 }) },
        {
          id: "pollNoHook",
          after: ["tick1"],
          build: (ctx) => ({
            type: "status_result",
            laneIndex: 0,
            seq: ctx.lastPollSeq(0, "tick1"),
            ok: true,
            seen: makeObs("unknown", ORDER_T0_MS + 2000, { changedAt: null, activeAt: null }),
            wallNowMs: ORDER_T0_MS + 2000,
          }),
        },
      ],
      assertOrder: ({ exitCode, stderr }) => {
        expect(exitCode).toBe(4);
        expect(stderr).toContain("att-stall: stalled:");
      },
    });
  });

  test("R1#5: failed readSent never drops fence and retries on next tick; slow readSent bounded by deadline", () => {
    runAllCausalOrders({
      config: {
        targetStatus: "done",
        any: false,
        timeoutMs: 3000,
        startWallMs: ORDER_T0_MS,
        lanes: [{ name: "sent-err", session: "se" }],
      },
      nodes: [
        { id: "tick0", build: () => ({ type: "tick", monoNowMs: 0, wallNowMs: ORDER_T0_MS }) },
        {
          id: "fenceFail",
          after: ["tick0"],
          build: () => ({ type: "fence_result", laneIndex: 0, watchGen: 0, ok: false, wallNowMs: ORDER_T0_MS + 50 }),
        },
        {
          id: "pollStaleDone0",
          after: ["tick0"],
          build: (ctx) => ({
            type: "status_result",
            laneIndex: 0,
            seq: ctx.lastPollSeq(0, "tick0"),
            ok: true,
            seen: makeObs("done", ORDER_T0_MS, { changedAt: new Date(ORDER_T0_MS).toISOString() }),
            wallNowMs: ORDER_T0_MS + 60,
          }),
        },
        { id: "tick1", after: ["fenceFail", "pollStaleDone0"], build: () => ({ type: "tick", monoNowMs: 2000, wallNowMs: ORDER_T0_MS + 2000 }) },
        {
          id: "fenceOk",
          after: ["tick1"],
          build: () => ({
            type: "fence_result",
            laneIndex: 0,
            watchGen: 0,
            ok: true,
            fence: { at: new Date(ORDER_T0_MS).toISOString(), state: "done", changedAt: new Date(ORDER_T0_MS).toISOString() },
            wallNowMs: ORDER_T0_MS + 2050,
          }),
        },
        {
          id: "deadline",
          after: ["fenceOk"],
          build: () => ({ type: "deadline", monoNowMs: 3000, wallNowMs: ORDER_T0_MS + 3000 }),
        },
      ],
      assertOrder: ({ exitCode, stderr }) => {
        expect(exitCode).toBe(1);
        expect(stderr).toBe("Timeout waiting for: sent-err\n");
      },
    });
  });

  test("R2#1: stale in-flight polls (null, older stall, older working) returning after newer watch are ignored", () => {
    runAllCausalOrders({
      config: {
        targetStatus: "done",
        any: false,
        timeoutMs: 4000,
        startWallMs: ORDER_T0_MS,
        lanes: [{ name: "stale-null", session: "s1" }],
      },
      nodes: [
        { id: "tick0", build: () => ({ type: "tick", monoNowMs: 0, wallNowMs: ORDER_T0_MS }) },
        {
          id: "fence0",
          after: ["tick0"],
          build: () => ({ type: "fence_result", laneIndex: 0, watchGen: 0, ok: true, fence: null, wallNowMs: ORDER_T0_MS }),
        },
        {
          id: "watchWork",
          after: ["tick0"],
          build: () => ({ type: "watch", laneIndex: 0, watchGen: 0, seen: makeObs("working", ORDER_T0_MS + 100), wallNowMs: ORDER_T0_MS + 100 }),
        },
        {
          id: "stalePollNull",
          after: ["watchWork"],
          build: (ctx) => ({
            type: "status_result",
            laneIndex: 0,
            seq: ctx.lastPollSeq(0, "tick0"),
            ok: true,
            seen: null,
            wallNowMs: ORDER_T0_MS + 200,
          }),
        },
        {
          id: "watchDone",
          after: ["watchWork"],
          build: () => ({ type: "watch", laneIndex: 0, watchGen: 0, seen: makeObs("done", ORDER_T0_MS + 300), wallNowMs: ORDER_T0_MS + 300 }),
        },
      ],
      assertOrder: ({ exitCode, stderr }) => {
        expect(exitCode).toBe(0);
        expect(stderr).toContain("stale-null: done");
      },
    });

    runAllCausalOrders({
      config: {
        targetStatus: "done",
        any: false,
        timeoutMs: 4000,
        startWallMs: ORDER_T0_MS,
        lanes: [
          {
            name: "stale-stall",
            session: "s2",
            launch: { at: new Date(ORDER_T0_MS - 35_000).toISOString(), prompted: true },
          },
        ],
      },
      nodes: [
        { id: "tick0", build: () => ({ type: "tick", monoNowMs: 0, wallNowMs: ORDER_T0_MS }) },
        {
          id: "fence0",
          after: ["tick0"],
          build: () => ({ type: "fence_result", laneIndex: 0, watchGen: 0, ok: true, fence: null, wallNowMs: ORDER_T0_MS }),
        },
        {
          id: "watchWork",
          after: ["tick0"],
          build: () => ({ type: "watch", laneIndex: 0, watchGen: 0, seen: makeObs("working", ORDER_T0_MS + 100), wallNowMs: ORDER_T0_MS + 100 }),
        },
        {
          id: "stalePollIdle",
          after: ["watchWork"],
          build: (ctx) => ({
            type: "status_result",
            laneIndex: 0,
            seq: ctx.lastPollSeq(0, "tick0"),
            ok: true,
            seen: makeObs("idle", ORDER_T0_MS, { changedAt: null, activeAt: null }),
            wallNowMs: ORDER_T0_MS + 200,
          }),
        },
        {
          id: "watchDone",
          after: ["stalePollIdle"],
          build: () => ({ type: "watch", laneIndex: 0, watchGen: 0, seen: makeObs("done", ORDER_T0_MS + 300), wallNowMs: ORDER_T0_MS + 300 }),
        },
      ],
      assertOrder: ({ exitCode, stderr }) => {
        expect(exitCode).toBe(0);
        expect(stderr).toContain("stale-stall: done");
      },
    });

    runAllCausalOrders({
      config: {
        targetStatus: "done",
        any: false,
        timeoutMs: 4000,
        startWallMs: ORDER_T0_MS,
        lanes: [{ name: "stale-work", session: "s3" }],
      },
      nodes: [
        { id: "tick0", build: () => ({ type: "tick", monoNowMs: 0, wallNowMs: ORDER_T0_MS }) },
        {
          id: "watchWork0",
          after: ["tick0"],
          build: () => ({ type: "watch", laneIndex: 0, watchGen: 0, seen: makeObs("working", ORDER_T0_MS), wallNowMs: ORDER_T0_MS }),
        },
        {
          id: "watchNull",
          after: ["watchWork0"],
          build: () => ({ type: "watch", laneIndex: 0, watchGen: 0, seen: null, wallNowMs: ORDER_T0_MS + 100 }),
        },
        {
          id: "stalePollWork",
          after: ["watchNull"],
          build: (ctx) => ({
            type: "status_result",
            laneIndex: 0,
            seq: ctx.lastPollSeq(0, "tick0"),
            ok: true,
            seen: makeObs("working", ORDER_T0_MS),
            wallNowMs: ORDER_T0_MS + 150,
          }),
        },
        {
          id: "inspectMissing",
          after: ["watchNull"],
          build: (ctx) => {
            const cmd = ctx.lastInspectCmd(0, "watchNull");
            return {
              type: "inspect_result",
              laneIndex: 0,
              seq: cmd.seq,
              reason: cmd.reason,
              ok: true,
              result: "missing",
              wallNowMs: ORDER_T0_MS + 200,
            };
          },
        },
      ],
      assertOrder: ({ exitCode, stderr }) => {
        expect(exitCode).toBe(0);
        expect(stderr).toContain("stale-work: merged");
      },
    });
  });

  test("R2#2: timely watch completion beats deadline; --any prints only one winner even when both complete", () => {
    runAllCausalOrders({
      config: {
        targetStatus: "done",
        any: false,
        timeoutMs: 1000,
        startWallMs: ORDER_T0_MS,
        lanes: [{ name: "w-done", session: "s1" }],
      },
      nodes: [
        { id: "tick0", build: () => ({ type: "tick", monoNowMs: 0, wallNowMs: ORDER_T0_MS }) },
        {
          id: "fence0",
          after: ["tick0"],
          build: () => ({ type: "fence_result", laneIndex: 0, watchGen: 0, ok: true, fence: null, wallNowMs: ORDER_T0_MS + 10 }),
        },
        {
          id: "watchDone",
          after: ["tick0"],
          build: () => ({ type: "watch", laneIndex: 0, watchGen: 0, seen: makeObs("done", ORDER_T0_MS + 20), wallNowMs: ORDER_T0_MS + 20 }),
        },
        {
          id: "lateDeadline",
          after: ["fence0", "watchDone"],
          build: () => ({ type: "deadline", monoNowMs: 1000, wallNowMs: ORDER_T0_MS + 1000 }),
        },
      ],
      assertOrder: ({ exitCode, stderr }) => {
        expect(exitCode).toBe(0);
        expect(stderr).toBe("w-done: done (0s)\n");
      },
    });

    runAllCausalOrders({
      config: {
        targetStatus: "done",
        any: true,
        timeoutMs: 1000,
        startWallMs: ORDER_T0_MS,
        lanes: [
          { name: "fast", session: "sf" },
          { name: "slow", session: "ss" },
        ],
      },
      nodes: [
        { id: "tick0", build: () => ({ type: "tick", monoNowMs: 0, wallNowMs: ORDER_T0_MS }) },
        {
          id: "fenceF",
          after: ["tick0"],
          build: () => ({ type: "fence_result", laneIndex: 0, watchGen: 0, ok: true, fence: null, wallNowMs: ORDER_T0_MS }),
        },
        {
          id: "fenceS",
          after: ["tick0"],
          build: () => ({ type: "fence_result", laneIndex: 1, watchGen: 0, ok: true, fence: null, wallNowMs: ORDER_T0_MS }),
        },
        {
          id: "pollF",
          after: ["tick0"],
          build: (ctx) => ({
            type: "status_result",
            laneIndex: 0,
            seq: ctx.lastPollSeq(0, "tick0"),
            ok: true,
            seen: makeObs("done", ORDER_T0_MS),
            wallNowMs: ORDER_T0_MS,
          }),
        },
        {
          id: "pollS",
          after: ["tick0"],
          build: (ctx) => ({
            type: "status_result",
            laneIndex: 1,
            seq: ctx.lastPollSeq(1, "tick0"),
            ok: true,
            seen: makeObs("done", ORDER_T0_MS),
            wallNowMs: ORDER_T0_MS,
          }),
        },
      ],
      assertOrder: ({ exitCode, stderr }) => {
        expect(exitCode).toBe(0);
        const lines = stderr.trim().split("\n");
        expect(lines.length).toBe(1);
        expect(lines[0]).toMatch(/^(fast|slow): done \(0s\)$/);
      },
    });
  });

  test("R2#3: watch stall/gone settle without <2s repoll; late inspect_result after exit produces zero output", () => {
    runAllCausalOrders({
      config: {
        targetStatus: "done",
        any: true,
        timeoutMs: 4000,
        startWallMs: ORDER_T0_MS,
        lanes: [
          { name: "late-a", session: "sa" },
          { name: "late-b", session: "sb" },
        ],
      },
      nodes: [
        { id: "tick0", build: () => ({ type: "tick", monoNowMs: 0, wallNowMs: ORDER_T0_MS }) },
        {
          id: "fenceA",
          after: ["tick0"],
          build: () => ({ type: "fence_result", laneIndex: 0, watchGen: 0, ok: true, fence: null, wallNowMs: ORDER_T0_MS }),
        },
        {
          id: "fenceB",
          after: ["tick0"],
          build: () => ({ type: "fence_result", laneIndex: 1, watchGen: 0, ok: true, fence: null, wallNowMs: ORDER_T0_MS }),
        },
        {
          id: "pollBoth",
          after: ["tick0"],
          build: (ctx) => ({
            type: "status_batch",
            items: [
              { laneIndex: 0, seq: ctx.lastPollSeq(0, "tick0"), ok: true, seen: makeObs("working", ORDER_T0_MS) },
              { laneIndex: 1, seq: ctx.lastPollSeq(1, "tick0"), ok: true, seen: makeObs("working", ORDER_T0_MS) },
            ],
            wallNowMs: ORDER_T0_MS,
          }),
        },
        {
          id: "watchNullA",
          after: ["pollBoth", "fenceA", "fenceB"],
          build: (ctx) => ({ type: "watch", laneIndex: 0, watchGen: ctx.state.lanes[0].watchGen, seen: null, wallNowMs: ORDER_T0_MS + 50 }),
        },
        {
          id: "confirmNullA",
          after: ["watchNullA"],
          build: (ctx) => {
            const cmd = ctx.lastConfirmCmd(0, "watchNullA");
            if (!cmd) return null;
            return { type: "confirm_result", laneIndex: 0, seq: cmd.seq, ok: true, seen: null, wallNowMs: ORDER_T0_MS + 60 };
          },
        },
        {
          id: "watchDoneB",
          after: ["confirmNullA"],
          build: (ctx) => ({ type: "watch", laneIndex: 1, watchGen: ctx.state.lanes[1].watchGen, seen: makeObs("done", ORDER_T0_MS + 100), wallNowMs: ORDER_T0_MS + 100 }),
        },
        {
          id: "lateInspectA",
          after: ["watchDoneB"],
          build: (ctx) => {
            const cmd = ctx.lastInspectCmd(0, "confirmNullA") ?? ctx.lastInspectCmd(0, "watchNullA");
            return {
              type: "inspect_result",
              laneIndex: 0,
              seq: cmd.seq,
              reason: cmd.reason,
              ok: true,
              result: "missing",
              wallNowMs: ORDER_T0_MS + 300,
            };
          },
        },
      ],
      assertOrder: ({ exitCode, stderr, pollRoundCount }) => {
        expect(exitCode).toBe(0);
        expect(pollRoundCount).toBe(1);
        expect(stderr).toBe("late-b: done (0s)\n");
      },
    });
  });

  test("R2#4: transient adopt/lookup error retries on next tick; slow lookup bounded by deadline", () => {
    runAllCausalOrders({
      config: {
        targetStatus: "done",
        any: false,
        timeoutMs: 6000,
        startWallMs: ORDER_T0_MS,
        lanes: [{ name: "adopt-retry", session: null, host: "local", mux: "rex", worktree: "/wt/adopt" }],
      },
      nodes: [
        { id: "tick0", build: () => ({ type: "tick", monoNowMs: 0, wallNowMs: ORDER_T0_MS }) },
        {
          id: "lookupFail",
          after: ["tick0"],
          build: () => ({ type: "lane_lookup", laneIndex: 0, reason: "unattached", ok: false, wallNowMs: ORDER_T0_MS + 50 }),
        },
        { id: "tick1", after: ["lookupFail"], build: () => ({ type: "tick", monoNowMs: 2000, wallNowMs: ORDER_T0_MS + 2000 }) },
        {
          id: "lookupOk",
          after: ["tick1"],
          build: () => ({
            type: "lane_lookup",
            laneIndex: 0,
            reason: "unattached",
            ok: true,
            lane: { handle: "adopt-retry", host: "local", mux: "tmux", worktree: "/wt/adopt", session: "s-tmux", launch: null },
            wallNowMs: ORDER_T0_MS + 2050,
          }),
        },
        {
          id: "fenceOk",
          after: ["lookupOk"],
          build: (ctx) => ({
            type: "fence_result",
            laneIndex: 0,
            watchGen: ctx.lastFenceCmd(0, "lookupOk")?.watchGen ?? 1,
            ok: true,
            fence: null,
            wallNowMs: ORDER_T0_MS + 2060,
          }),
        },
        {
          id: "watchDone",
          after: ["lookupOk"],
          build: (ctx) => ({
            type: "watch",
            laneIndex: 0,
            watchGen: ctx.state.lanes[0].watchGen,
            seen: makeObs("done", ORDER_T0_MS + 2070),
            wallNowMs: ORDER_T0_MS + 2070,
          }),
        },
      ],
      assertOrder: ({ exitCode, stderr, allCommands }) => {
        expect(exitCode).toBe(0);
        expect(stderr).toContain("adopt-retry: done");
        expect(allCommands.some((c) => c.type === "adopt_runtime" && c.mux === "tmux")).toBe(true);
      },
    });
  });

  test("R3#2: per-lane poll working sets seenAgent immediately while sibling poll is pending, so watch(null) exits 3", () => {
    runAllCausalOrders({
      config: {
        targetStatus: "done",
        any: false,
        timeoutMs: 2000,
        startWallMs: ORDER_T0_MS,
        lanes: [
          { name: "a", session: "sa" },
          { name: "b", session: "sb" },
        ],
      },
      nodes: [
        { id: "tick0", build: () => ({ type: "tick", monoNowMs: 0, wallNowMs: ORDER_T0_MS }) },
        {
          id: "fenceA",
          after: ["tick0"],
          build: () => ({ type: "fence_result", laneIndex: 0, watchGen: 0, ok: true, fence: null, wallNowMs: ORDER_T0_MS + 5 }),
        },
        {
          id: "pollAWork",
          after: ["tick0"],
          build: (ctx) => ({
            type: "status_result",
            laneIndex: 0,
            seq: ctx.lastPollSeq(0, "tick0"),
            ok: true,
            seen: makeObs("working", ORDER_T0_MS + 10),
            wallNowMs: ORDER_T0_MS + 10,
          }),
        },
        {
          id: "watchANull",
          after: ["pollAWork"],
          build: (ctx) => ({ type: "watch", laneIndex: 0, watchGen: ctx.state.lanes[0].watchGen, seen: null, wallNowMs: ORDER_T0_MS + 20 }),
        },
        {
          id: "confirmANull",
          after: ["watchANull"],
          build: (ctx) => {
            const cmd = ctx.lastConfirmCmd(0, "watchANull");
            if (!cmd) return null;
            return { type: "confirm_result", laneIndex: 0, seq: cmd.seq, ok: true, seen: null, wallNowMs: ORDER_T0_MS + 25 };
          },
        },
        {
          id: "inspectAExists",
          after: ["confirmANull"],
          build: (ctx) => {
            const cmd = ctx.lastInspectCmd(0, "confirmANull") ?? ctx.lastInspectCmd(0, "watchANull");
            return {
              type: "inspect_result",
              laneIndex: 0,
              seq: cmd.seq,
              reason: cmd.reason,
              ok: true,
              result: "exists",
              wallNowMs: ORDER_T0_MS + 30,
            };
          },
        },
        {
          id: "deadline",
          after: ["inspectAExists"],
          build: () => ({ type: "deadline", monoNowMs: 2000, wallNowMs: ORDER_T0_MS + 2000 }),
        },
      ],
      assertOrder: ({ exitCode, stderr }) => {
        expect(exitCode).toBe(3);
        expect(stderr).toBe("a: agent exited unexpectedly\n");
      },
    });
  });

  test("R3#3: watch stall/exit during hung sibling settles as exit 4/3 on deadline (not 1); fast --any lane beats hung sibling", () => {
    runAllCausalOrders({
      config: {
        targetStatus: "done",
        any: true,
        timeoutMs: 1000,
        startWallMs: ORDER_T0_MS,
        lanes: [
          {
            name: "a",
            session: "sa",
            launch: { at: new Date(ORDER_T0_MS - 35_000).toISOString(), prompted: true },
          },
          { name: "b", session: "sb" },
        ],
      },
      nodes: [
        { id: "tick0", build: () => ({ type: "tick", monoNowMs: 0, wallNowMs: ORDER_T0_MS }) },
        {
          id: "fenceA",
          after: ["tick0"],
          build: () => ({ type: "fence_result", laneIndex: 0, watchGen: 0, ok: true, fence: null, wallNowMs: ORDER_T0_MS + 10 }),
        },
        {
          id: "watchAStall",
          after: ["tick0"],
          build: () => ({
            type: "watch",
            laneIndex: 0,
            watchGen: 0,
            seen: makeObs("idle", ORDER_T0_MS + 20, { changedAt: null, activeAt: null }),
            wallNowMs: ORDER_T0_MS + 20,
          }),
        },
        {
          id: "deadline",
          after: ["fenceA", "watchAStall"],
          build: () => ({ type: "deadline", monoNowMs: 1000, wallNowMs: ORDER_T0_MS + 1000 }),
        },
      ],
      assertOrder: ({ exitCode, stderr }) => {
        expect(exitCode).toBe(4);
        expect(stderr).toContain("a: stalled:");
      },
    });

    runAllCausalOrders({
      config: {
        targetStatus: "done",
        any: true,
        timeoutMs: 1000,
        startWallMs: ORDER_T0_MS,
        lanes: [
          { name: "a", session: "sa" },
          { name: "b", session: "sb" },
        ],
      },
      nodes: [
        { id: "tick0", build: () => ({ type: "tick", monoNowMs: 0, wallNowMs: ORDER_T0_MS }) },
        {
          id: "watchAWork",
          after: ["tick0"],
          build: () => ({ type: "watch", laneIndex: 0, watchGen: 0, seen: makeObs("working", ORDER_T0_MS + 10), wallNowMs: ORDER_T0_MS + 10 }),
        },
        {
          id: "watchANull",
          after: ["watchAWork"],
          build: () => ({ type: "watch", laneIndex: 0, watchGen: 0, seen: null, wallNowMs: ORDER_T0_MS + 20 }),
        },
        {
          id: "inspectAExists",
          after: ["watchANull"],
          build: (ctx) => {
            const cmd = ctx.lastInspectCmd(0, "watchANull");
            return {
              type: "inspect_result",
              laneIndex: 0,
              seq: cmd.seq,
              reason: cmd.reason,
              ok: true,
              result: "exists",
              wallNowMs: ORDER_T0_MS + 30,
            };
          },
        },
        {
          id: "deadline",
          after: ["inspectAExists"],
          build: () => ({ type: "deadline", monoNowMs: 1000, wallNowMs: ORDER_T0_MS + 1000 }),
        },
      ],
      assertOrder: ({ exitCode, stderr }) => {
        expect(exitCode).toBe(3);
        expect(stderr).toBe("a: agent exited unexpectedly\n");
      },
    });

    runAllCausalOrders({
      config: {
        targetStatus: "done",
        any: true,
        timeoutMs: 1000,
        startWallMs: ORDER_T0_MS,
        lanes: [
          { name: "fast", session: "sf" },
          { name: "hung", session: "sh" },
        ],
      },
      nodes: [
        { id: "tick0", build: () => ({ type: "tick", monoNowMs: 0, wallNowMs: ORDER_T0_MS }) },
        {
          id: "fenceFast",
          after: ["tick0"],
          build: () => ({ type: "fence_result", laneIndex: 0, watchGen: 0, ok: true, fence: null, wallNowMs: ORDER_T0_MS + 10 }),
        },
        {
          id: "pollFastDone",
          after: ["tick0"],
          build: (ctx) => ({
            type: "status_result",
            laneIndex: 0,
            seq: ctx.lastPollSeq(0, "tick0"),
            ok: true,
            seen: makeObs("done", ORDER_T0_MS + 20),
            wallNowMs: ORDER_T0_MS + 20,
          }),
        },
      ],
      assertOrder: ({ exitCode, stderr }) => {
        expect(exitCode).toBe(0);
        expect(stderr).toBe("fast: done (0s)\n");
      },
    });
  });

  test("slow inspect_path across tick boundary: confirming null does not discard in-flight inspect, recovery does", () => {
    runAllCausalOrders({
      config: {
        targetStatus: "done",
        any: false,
        timeoutMs: 5000,
        startWallMs: ORDER_T0_MS,
        lanes: [{ name: "slow-inspect", session: "si" }],
      },
      nodes: [
        { id: "tick0", build: () => ({ type: "tick", monoNowMs: 0, wallNowMs: ORDER_T0_MS }) },
        {
          id: "poll0Work",
          after: ["tick0"],
          build: (ctx) => ({
            type: "status_result",
            laneIndex: 0,
            seq: ctx.lastPollSeq(0, "tick0"),
            ok: true,
            seen: makeObs("working", ORDER_T0_MS),
            wallNowMs: ORDER_T0_MS,
          }),
        },
        {
          id: "watchNull",
          after: ["poll0Work"],
          build: (ctx) => ({ type: "watch", laneIndex: 0, watchGen: ctx.state.lanes[0].watchGen, seen: null, wallNowMs: ORDER_T0_MS + 100 }),
        },
        {
          id: "confirmNull",
          after: ["watchNull"],
          build: (ctx) => {
            const cmd = ctx.lastConfirmCmd(0, "watchNull");
            if (!cmd) return null;
            return { type: "confirm_result", laneIndex: 0, seq: cmd.seq, ok: true, seen: null, wallNowMs: ORDER_T0_MS + 110 };
          },
        },
        { id: "tick1", after: ["confirmNull"], build: () => ({ type: "tick", monoNowMs: 2000, wallNowMs: ORDER_T0_MS + 2000 }) },
        {
          id: "poll1Null",
          after: ["tick1"],
          build: (ctx) => {
            const seq = ctx.lastPollSeq(0, "tick1");
            if (seq === null) return null;
            return {
              type: "status_result",
              laneIndex: 0,
              seq,
              ok: true,
              seen: null,
              wallNowMs: ORDER_T0_MS + 2010,
            };
          },
        },
        {
          id: "inspectMissing",
          after: ["confirmNull"],
          build: (ctx) => {
            const cmd = ctx.lastInspectCmd(0, "confirmNull") ?? ctx.lastInspectCmd(0, "watchNull");
            return {
              type: "inspect_result",
              laneIndex: 0,
              seq: cmd.seq,
              reason: cmd.reason,
              ok: true,
              result: "missing",
              wallNowMs: ORDER_T0_MS + 2050,
            };
          },
        },
      ],
      assertOrder: ({ exitCode, stderr }) => {
        expect(exitCode).toBe(0);
        expect(stderr).toBe("slow-inspect: merged (2s)\n");
      },
    });

    runAllCausalOrders({
      config: {
        targetStatus: "done",
        any: false,
        timeoutMs: 5000,
        startWallMs: ORDER_T0_MS,
        lanes: [{ name: "slow-unseen", session: "su" }],
      },
      nodes: [
        { id: "tick0", build: () => ({ type: "tick", monoNowMs: 0, wallNowMs: ORDER_T0_MS }) },
        {
          id: "poll0Null",
          after: ["tick0"],
          build: (ctx) => ({
            type: "status_result",
            laneIndex: 0,
            seq: ctx.lastPollSeq(0, "tick0"),
            ok: true,
            seen: null,
            wallNowMs: ORDER_T0_MS,
          }),
        },
        {
          id: "lookupMissing",
          after: ["poll0Null"],
          build: () => ({
            type: "lane_lookup",
            laneIndex: 0,
            reason: "unseen_null",
            ok: true,
            lane: null,
            wallNowMs: ORDER_T0_MS + 50,
          }),
        },
        { id: "tick1", after: ["lookupMissing"], build: () => ({ type: "tick", monoNowMs: 2000, wallNowMs: ORDER_T0_MS + 2000 }) },
        {
          id: "poll1Null",
          after: ["tick1"],
          build: (ctx) => {
            const seq = ctx.lastPollSeq(0, "tick1");
            if (seq === null) return null;
            return {
              type: "status_result",
              laneIndex: 0,
              seq,
              ok: true,
              seen: null,
              wallNowMs: ORDER_T0_MS + 2010,
            };
          },
        },
        {
          id: "inspectMissing",
          after: ["lookupMissing"],
          build: (ctx) => {
            const cmd = ctx.lastInspectCmd(0, "lookupMissing");
            return {
              type: "inspect_result",
              laneIndex: 0,
              seq: cmd.seq,
              reason: cmd.reason,
              ok: true,
              result: "missing",
              wallNowMs: ORDER_T0_MS + 2050,
            };
          },
        },
      ],
      assertOrder: ({ exitCode, stderr }) => {
        expect(exitCode).toBe(0);
        expect(stderr).toBe("slow-unseen: merged (2s)\n");
      },
    });
  });

  test("interrogate state-machine invariants: stale failed poll, missing_record exists, wedged inspect_gone, and pendingObs timestamp", () => {
    let s1 = createInitialState({
      targetStatus: "done",
      any: false,
      timeoutMs: 10_000,
      startWallMs: ORDER_T0_MS,
      lanes: [{ name: "a", session: "sa" }],
    });
    let r1 = step(s1, { type: "tick", monoNowMs: 0, wallNowMs: ORDER_T0_MS });
    s1 = r1.state;
    const pollSeq1 = r1.commands.find((c) => c.type === "start_poll_round").lanes[0].seq;
    s1 = step(s1, { type: "fence_result", laneIndex: 0, watchGen: 0, ok: true, fence: null, wallNowMs: ORDER_T0_MS + 10 }).state;
    s1 = step(s1, { type: "watch", laneIndex: 0, watchGen: 0, seen: makeObs("working", ORDER_T0_MS + 20), wallNowMs: ORDER_T0_MS + 20 }).state;
    r1 = step(s1, { type: "watch", laneIndex: 0, watchGen: 0, seen: null, wallNowMs: ORDER_T0_MS + 30 });
    s1 = r1.state;
    const inspectSeq1 = r1.commands.find((c) => c.type === "inspect_path").seq;
    s1 = step(s1, { type: "inspect_result", laneIndex: 0, seq: inspectSeq1, reason: "gone", ok: false, wallNowMs: ORDER_T0_MS + 40 }).state;
    const nextSeqBefore = s1.nextSeq;
    const staleFail = step(s1, { type: "status_result", laneIndex: 0, seq: pollSeq1, ok: false, wallNowMs: ORDER_T0_MS + 50 });
    expect(staleFail.commands).toEqual([]);
    expect(staleFail.state.nextSeq).toBe(nextSeqBefore);
    expect(staleFail.state.lanes[0].inspectInFlightSeq).toBeNull();
    expect(staleFail.state.lanes[0].pollInFlightSeq).toBeNull();

    let s2 = createInitialState({
      targetStatus: "done",
      any: false,
      timeoutMs: 5000,
      startWallMs: ORDER_T0_MS,
      lanes: [{ name: "a", session: "sa" }],
    });
    let r2 = step(s2, { type: "tick", monoNowMs: 0, wallNowMs: ORDER_T0_MS });
    s2 = r2.state;
    const p1 = r2.commands.find((c) => c.type === "start_poll_round").lanes[0].seq;
    s2 = step(s2, { type: "fence_result", laneIndex: 0, watchGen: 0, ok: true, fence: null, wallNowMs: ORDER_T0_MS + 10 }).state;
    r2 = step(s2, { type: "status_result", laneIndex: 0, seq: p1, ok: true, seen: null, wallNowMs: ORDER_T0_MS + 100 });
    s2 = r2.state;
    const lookupSeq = r2.commands.find((c) => c.type === "lookup_lane").seq;
    r2 = step(s2, { type: "tick", monoNowMs: 2000, wallNowMs: ORDER_T0_MS + 2000 });
    s2 = r2.state;
    const p2 = r2.commands.find((c) => c.type === "start_poll_round").lanes[0].seq;
    r2 = step(s2, { type: "lane_lookup", laneIndex: 0, seq: lookupSeq, reason: "unseen_null", ok: true, lane: null, wallNowMs: ORDER_T0_MS + 2050 });
    s2 = r2.state;
    const iSeq = r2.commands.find((c) => c.type === "inspect_path").seq;
    s2 = step(s2, { type: "inspect_result", laneIndex: 0, seq: iSeq, reason: "missing_record", ok: true, result: "exists", wallNowMs: ORDER_T0_MS + 2100 }).state;
    r2 = step(s2, { type: "status_result", laneIndex: 0, seq: p2, ok: true, seen: makeObs("done", ORDER_T0_MS + 2200), wallNowMs: ORDER_T0_MS + 2200 });
    expect(r2.state.lanes[0].phase).toBe("reached");
    expect(r2.commands.some((c) => c.type === "exit" && c.code === 0)).toBe(true);

    let s3 = createInitialState({
      targetStatus: "done",
      any: false,
      timeoutMs: 10_000,
      startWallMs: ORDER_T0_MS,
      lanes: [{ name: "a", session: "sa" }],
    });
    s3 = step(s3, { type: "tick", monoNowMs: 0, wallNowMs: ORDER_T0_MS }).state;
    s3 = step(s3, { type: "fence_result", laneIndex: 0, watchGen: 0, ok: true, fence: null, wallNowMs: ORDER_T0_MS + 10 }).state;
    s3 = step(s3, { type: "watch", laneIndex: 0, watchGen: 0, seen: makeObs("working", ORDER_T0_MS + 20), wallNowMs: ORDER_T0_MS + 20 }).state;
    let r3 = step(s3, { type: "watch", laneIndex: 0, watchGen: 0, seen: null, wallNowMs: ORDER_T0_MS + 30 });
    s3 = r3.state;
    const failedInspectSeq = r3.commands.find((c) => c.type === "inspect_path").seq;
    s3 = step(s3, { type: "inspect_result", laneIndex: 0, seq: failedInspectSeq, reason: "gone", ok: false, wallNowMs: ORDER_T0_MS + 40 }).state;
    r3 = step(s3, { type: "tick", monoNowMs: 2000, wallNowMs: ORDER_T0_MS + 2000 });
    const retryInspect = r3.commands.find((c) => c.type === "inspect_path");
    expect(retryInspect).toBeDefined();
    r3 = step(r3.state, { type: "inspect_result", laneIndex: 0, seq: retryInspect.seq, reason: "gone", ok: true, result: "missing", wallNowMs: ORDER_T0_MS + 2050 });
    expect(r3.commands.some((c) => c.type === "exit" && c.code === 0)).toBe(true);

    let s4a = createInitialState({
      targetStatus: "done",
      any: false,
      timeoutMs: 60_000,
      startWallMs: ORDER_T0_MS + 5000,
      lanes: [{ name: "a", session: "sa", launch: { at: new Date(ORDER_T0_MS).toISOString(), prompted: true } }],
    });
    let r4a = step(s4a, { type: "tick", monoNowMs: 0, wallNowMs: ORDER_T0_MS + 5000 });
    s4a = r4a.state;
    const seq4a = r4a.commands.find((c) => c.type === "start_poll_round").lanes[0].seq;
    s4a = step(s4a, {
      type: "status_result",
      laneIndex: 0,
      seq: seq4a,
      ok: true,
      seen: { state: "idle", changedAt: null, activeAt: null, now: new Date(ORDER_T0_MS + 5100).toISOString() },
      wallNowMs: ORDER_T0_MS + 5100,
    }).state;
    r4a = step(s4a, { type: "fence_result", laneIndex: 0, watchGen: 0, ok: true, fence: null, wallNowMs: ORDER_T0_MS + 31_000 });
    expect(r4a.commands).toEqual([]);
    expect(r4a.state.lanes[0].phase).toBe("watching");

    let s4b = createInitialState({
      targetStatus: "done",
      any: false,
      timeoutMs: 200_000,
      startWallMs: ORDER_T0_MS + 1000,
      lanes: [{ name: "b", session: "sb" }],
    });
    let r4b = step(s4b, { type: "tick", monoNowMs: 0, wallNowMs: ORDER_T0_MS + 1000 });
    s4b = r4b.state;
    const seq4b = r4b.commands.find((c) => c.type === "start_poll_round").lanes[0].seq;
    s4b = step(s4b, {
      type: "status_result",
      laneIndex: 0,
      seq: seq4b,
      ok: true,
      seen: {
        state: "done",
        changedAt: new Date(ORDER_T0_MS - 5000).toISOString(),
        activeAt: new Date(ORDER_T0_MS - 5000).toISOString(),
        now: new Date(ORDER_T0_MS + 1100).toISOString(),
      },
      wallNowMs: ORDER_T0_MS + 1100,
    }).state;
    r4b = step(s4b, {
      type: "fence_result",
      laneIndex: 0,
      watchGen: 0,
      ok: true,
      fence: {
        at: new Date(ORDER_T0_MS).toISOString(),
        state: "done",
        changedAt: new Date(ORDER_T0_MS - 5000).toISOString(),
      },
      wallNowMs: ORDER_T0_MS + 121_000,
    });
    expect(r4b.commands).toEqual([]);
    expect(r4b.state.lanes[0].phase).toBe("watching");
  });

  test("PR227-R1#1 & #2: confirming null preserves in-flight lane_lookup and inspect_gone while rejecting older working polls", () => {
    runAllCausalOrders({
      config: {
        targetStatus: "done",
        any: true,
        timeoutMs: 5000,
        startWallMs: ORDER_T0_MS,
        lanes: [
          { name: "exiter", session: "se" },
          { name: "unseen-merged", session: "sm" },
        ],
      },
      nodes: [
        { id: "tick0", build: () => ({ type: "tick", monoNowMs: 0, wallNowMs: ORDER_T0_MS }) },
        {
          id: "fence0",
          after: ["tick0"],
          build: (ctx) => ({
            type: "fence_result",
            laneIndex: 0,
            watchGen: ctx.lastFenceCmd(0, "tick0")?.watchGen ?? 0,
            ok: true,
            fence: null,
            wallNowMs: ORDER_T0_MS,
          }),
        },
        {
          id: "fence1",
          after: ["tick0"],
          build: (ctx) => ({
            type: "fence_result",
            laneIndex: 1,
            watchGen: ctx.lastFenceCmd(1, "tick0")?.watchGen ?? 0,
            ok: true,
            fence: null,
            wallNowMs: ORDER_T0_MS,
          }),
        },
        {
          id: "poll0Exiter",
          after: ["tick0"],
          build: (ctx) => ({
            type: "status_result",
            laneIndex: 0,
            seq: ctx.lastPollSeq(0, "tick0"),
            ok: true,
            seen: makeObs("working", ORDER_T0_MS),
            wallNowMs: ORDER_T0_MS,
          }),
        },
        {
          id: "poll0MergedNull",
          after: ["tick0"],
          build: (ctx) => ({
            type: "status_result",
            laneIndex: 1,
            seq: ctx.lastPollSeq(1, "tick0"),
            ok: true,
            seen: null,
            wallNowMs: ORDER_T0_MS,
          }),
        },
        {
          id: "watchNullMergedConfirm",
          after: ["poll0MergedNull"],
          build: () => ({
            type: "watch",
            laneIndex: 1,
            watchGen: 0,
            seen: null,
            wallNowMs: ORDER_T0_MS + 10,
          }),
        },
        {
          id: "watchNullExiter",
          after: ["poll0Exiter", "fence0"],
          build: (ctx) => ({
            type: "watch",
            laneIndex: 0,
            watchGen: ctx.state.lanes[0].watchGen,
            seen: null,
            wallNowMs: ORDER_T0_MS + 20,
          }),
        },
        {
          id: "confirmNullExiter",
          after: ["watchNullExiter"],
          build: (ctx) => {
            const cmd = ctx.lastConfirmCmd(0, "watchNullExiter");
            if (!cmd) return null;
            return {
              type: "confirm_result",
              laneIndex: 0,
              seq: cmd.seq,
              ok: true,
              seen: null,
              wallNowMs: ORDER_T0_MS + 25,
            };
          },
        },
        {
          id: "inspectExiterExists",
          after: ["confirmNullExiter"],
          build: (ctx) => {
            const cmd = ctx.lastInspectCmd(0, "confirmNullExiter") ?? ctx.lastInspectCmd(0, "watchNullExiter");
            if (!cmd) return null;
            return {
              type: "inspect_result",
              laneIndex: 0,
              seq: cmd.seq,
              reason: cmd.reason,
              ok: true,
              result: "exists",
              wallNowMs: ORDER_T0_MS + 30,
            };
          },
        },
        {
          id: "lookupMergedNull",
          after: ["poll0MergedNull", "watchNullMergedConfirm"],
          build: (ctx) => {
            const cmd = ctx.cmdsByNode.get("poll0MergedNull")?.find((c) => c.type === "lookup_lane");
            return {
              type: "lane_lookup",
              laneIndex: 1,
              seq: cmd?.seq,
              reason: "unseen_null",
              ok: true,
              lane: null,
              wallNowMs: ORDER_T0_MS + 40,
            };
          },
        },
        {
          id: "inspectMergedMissing",
          after: ["lookupMergedNull"],
          build: (ctx) => {
            const cmd = ctx.lastInspectCmd(1, "lookupMergedNull");
            if (!cmd) return null;
            return {
              type: "inspect_result",
              laneIndex: 1,
              seq: cmd.seq,
              reason: cmd.reason,
              ok: true,
              result: "missing",
              wallNowMs: ORDER_T0_MS + 50,
            };
          },
        },
      ],
      assertOrder: ({ exitCode, stderr }) => {
        expect(exitCode).toBe(0);
        expect(stderr).toBe("unseen-merged: merged (0s)\n");
      },
    });

    runAllCausalOrders({
      config: {
        targetStatus: "done",
        any: false,
        timeoutMs: 5000,
        startWallMs: ORDER_T0_MS,
        lanes: [{ name: "gone-lane", session: "sg" }],
      },
      nodes: [
        { id: "tick0", build: () => ({ type: "tick", monoNowMs: 0, wallNowMs: ORDER_T0_MS }) },
        {
          id: "fence0",
          after: ["tick0"],
          build: (ctx) => ({
            type: "fence_result",
            laneIndex: 0,
            watchGen: ctx.lastFenceCmd(0, "tick0")?.watchGen ?? 0,
            ok: true,
            fence: null,
            wallNowMs: ORDER_T0_MS,
          }),
        },
        {
          id: "poll0Work",
          after: ["tick0"],
          build: (ctx) => ({
            type: "status_result",
            laneIndex: 0,
            seq: ctx.lastPollSeq(0, "tick0"),
            ok: true,
            seen: makeObs("working", ORDER_T0_MS),
            wallNowMs: ORDER_T0_MS,
          }),
        },
        {
          id: "watchNull1",
          after: ["poll0Work", "fence0"],
          build: (ctx) => ({
            type: "watch",
            laneIndex: 0,
            watchGen: ctx.state.lanes[0].watchGen,
            seen: null,
            wallNowMs: ORDER_T0_MS + 50,
          }),
        },
        {
          id: "confirmNull1",
          after: ["watchNull1"],
          build: (ctx) => {
            const cmd = ctx.lastConfirmCmd(0, "watchNull1");
            if (!cmd) return null;
            return {
              type: "confirm_result",
              laneIndex: 0,
              seq: cmd.seq,
              ok: true,
              seen: null,
              wallNowMs: ORDER_T0_MS + 60,
            };
          },
        },
        { id: "tick1", after: ["confirmNull1"], build: () => ({ type: "tick", monoNowMs: 2000, wallNowMs: ORDER_T0_MS + 2000 }) },
        {
          id: "confirmNullAfterTick1",
          after: ["tick1"],
          build: (ctx) => ({
            type: "watch",
            laneIndex: 0,
            watchGen: ctx.state.lanes[0].watchGen,
            seen: null,
            wallNowMs: ORDER_T0_MS + 2010,
          }),
        },
        {
          id: "stalePoll1Working",
          after: ["confirmNullAfterTick1"],
          build: (ctx) => ({
            type: "status_result",
            laneIndex: 0,
            seq: ctx.lastPollSeq(0, "tick1"),
            ok: true,
            seen: makeObs("working", ORDER_T0_MS + 2005),
            wallNowMs: ORDER_T0_MS + 2020,
          }),
        },
        {
          id: "inspectMissing",
          after: ["confirmNull1"],
          build: (ctx) => {
            const cmd = ctx.lastInspectCmd(0, "confirmNull1") ?? ctx.lastInspectCmd(0, "watchNull1");
            return {
              type: "inspect_result",
              laneIndex: 0,
              seq: cmd.seq,
              reason: cmd.reason,
              ok: true,
              result: "missing",
              wallNowMs: ORDER_T0_MS + 2050,
            };
          },
        },
      ],
      assertOrder: ({ exitCode, stderr }) => {
        expect(exitCode).toBe(0);
        expect(stderr).toBe("gone-lane: merged (2s)\n");
      },
    });
  });

  test("PR227-R1#4, #5, #6: multi-observation fence buffer, watch_ended retry, and ambiguous watch(null) confirmation", () => {
    let s4 = createInitialState({
      targetStatus: "done",
      any: false,
      timeoutMs: 5000,
      startWallMs: ORDER_T0_MS,
      lanes: [{ name: "a", session: "sa" }],
    });
    s4 = step(s4, { type: "tick", monoNowMs: 0, wallNowMs: ORDER_T0_MS }).state;
    s4 = step(s4, { type: "watch", laneIndex: 0, watchGen: 0, seen: makeObs("done", ORDER_T0_MS + 20), wallNowMs: ORDER_T0_MS + 20 }).state;
    s4 = step(s4, { type: "watch", laneIndex: 0, watchGen: 0, seen: makeObs("working", ORDER_T0_MS + 50), wallNowMs: ORDER_T0_MS + 50 }).state;
    const r4 = step(s4, { type: "fence_result", laneIndex: 0, watchGen: 0, ok: true, fence: null, wallNowMs: ORDER_T0_MS + 80 });
    expect(r4.state.lanes[0].phase).toBe("reached");
    expect(r4.commands.some((c) => c.type === "exit" && c.code === 0)).toBe(true);

    let s4b = createInitialState({
      targetStatus: "done",
      any: false,
      timeoutMs: 60_000,
      startWallMs: ORDER_T0_MS + 35_000,
      lanes: [{ name: "b", session: "sb", launch: { at: new Date(ORDER_T0_MS).toISOString(), prompted: true } }],
    });
    s4b = step(s4b, { type: "tick", monoNowMs: 0, wallNowMs: ORDER_T0_MS + 35_000 }).state;
    s4b = step(s4b, {
      type: "watch",
      laneIndex: 0,
      watchGen: 0,
      seen: { state: "idle", changedAt: null, activeAt: null, now: new Date(ORDER_T0_MS + 35_010).toISOString() },
      wallNowMs: ORDER_T0_MS + 35_010,
    }).state;
    s4b = step(s4b, {
      type: "watch",
      laneIndex: 0,
      watchGen: 0,
      seen: makeObs("working", ORDER_T0_MS + 35_020),
      wallNowMs: ORDER_T0_MS + 35_020,
    }).state;
    const r4b = step(s4b, { type: "fence_result", laneIndex: 0, watchGen: 0, ok: true, fence: null, wallNowMs: ORDER_T0_MS + 35_030 });
    expect(r4b.state.lanes[0].phase).toBe("watching");
    expect(r4b.commands).toEqual([]);

    let s5 = createInitialState({
      targetStatus: "done",
      any: false,
      timeoutMs: 10_000,
      startWallMs: ORDER_T0_MS,
      lanes: [{ name: "w", session: "sw" }],
    });
    s5 = step(s5, { type: "tick", monoNowMs: 0, wallNowMs: ORDER_T0_MS }).state;
    expect(s5.lanes[0].watchActive).toBe(true);
    s5 = step(s5, { type: "watch_ended", laneIndex: 0, watchGen: 99 }).state;
    expect(s5.lanes[0].watchActive).toBe(true);
    s5 = step(s5, { type: "watch_ended", laneIndex: 0, watchGen: 0 }).state;
    expect(s5.lanes[0].watchActive).toBe(false);
    const r5 = step(s5, { type: "tick", monoNowMs: 2000, wallNowMs: ORDER_T0_MS + 2000 });
    expect(r5.commands.some((c) => c.type === "start_watch" && c.laneIndex === 0)).toBe(true);

    let s6 = createInitialState({
      targetStatus: "done",
      any: false,
      timeoutMs: 5000,
      startWallMs: ORDER_T0_MS,
      lanes: [{ name: "t", session: "st" }],
    });
    const t0 = step(s6, { type: "tick", monoNowMs: 0, wallNowMs: ORDER_T0_MS });
    s6 = t0.state;
    const pollSeq0 = t0.commands.find((c) => c.type === "start_poll_round").lanes[0].seq;
    const fenceCmd0 = t0.commands.find((c) => c.type === "read_fence");
    const r6Poll = step(s6, {
      type: "status_result",
      laneIndex: 0,
      seq: pollSeq0,
      ok: true,
      seen: makeObs("working", ORDER_T0_MS + 20),
      wallNowMs: ORDER_T0_MS + 20,
    });
    s6 = r6Poll.state;
    expect(s6.lanes[0].watchGen).toBe(0);
    expect(r6Poll.commands.some((c) => c.type === "stop_watch")).toBe(false);
    expect(r6Poll.commands.some((c) => c.type === "start_watch")).toBe(false);

    const r6StaleWatchNull = step(s6, { type: "watch", laneIndex: 0, watchGen: 0, seen: null, wallNowMs: ORDER_T0_MS + 40 });
    const confirm6 = r6StaleWatchNull.commands.find((c) => c.type === "confirm_status");
    expect(confirm6).toBeDefined();
    expect(r6StaleWatchNull.commands.some((c) => c.type === "inspect_path")).toBe(false);
    expect(r6StaleWatchNull.state.lanes[0].phase).toBe("watching");

    const r6ConfirmedAlive = step(r6StaleWatchNull.state, {
      type: "confirm_result",
      laneIndex: 0,
      seq: confirm6.seq,
      ok: true,
      seen: makeObs("working", ORDER_T0_MS + 45),
      wallNowMs: ORDER_T0_MS + 45,
    });
    expect(r6ConfirmedAlive.state.lanes[0].phase).toBe("watching");
    expect(r6ConfirmedAlive.commands).toEqual([]);

    const r6Fence = step(r6ConfirmedAlive.state, {
      type: "fence_result",
      laneIndex: 0,
      watchGen: fenceCmd0.watchGen,
      ok: true,
      fence: null,
      wallNowMs: ORDER_T0_MS + 50,
    });
    expect(r6Fence.state.lanes[0].fenceLoaded).toBe(true);

    let s7 = createInitialState({
      targetStatus: "done",
      any: false,
      timeoutMs: 5000,
      startWallMs: ORDER_T0_MS,
      lanes: [{ name: "done-then-exit", session: "sd" }],
    });
    const t7 = step(s7, { type: "tick", monoNowMs: 0, wallNowMs: ORDER_T0_MS });
    s7 = t7.state;
    const p7 = t7.commands.find((c) => c.type === "start_poll_round").lanes[0].seq;
    const f7 = t7.commands.find((c) => c.type === "read_fence");
    s7 = step(s7, {
      type: "status_result",
      laneIndex: 0,
      seq: p7,
      ok: true,
      seen: makeObs("done", ORDER_T0_MS + 10),
      wallNowMs: ORDER_T0_MS + 10,
    }).state;
    const r7WatchNull = step(s7, {
      type: "watch",
      laneIndex: 0,
      watchGen: s7.lanes[0].watchGen,
      seen: null,
      wallNowMs: ORDER_T0_MS + 20,
    });
    const c7 = r7WatchNull.commands.find((c) => c.type === "confirm_status");
    expect(c7).toBeDefined();
    const r7ConfirmNull = step(r7WatchNull.state, {
      type: "confirm_result",
      laneIndex: 0,
      seq: c7.seq,
      ok: true,
      seen: null,
      wallNowMs: ORDER_T0_MS + 25,
    });
    s7 = r7ConfirmNull.state;
    const i7 = r7ConfirmNull.commands.find((c) => c.type === "inspect_path");
    const r7Inspect = step(s7, {
      type: "inspect_result",
      laneIndex: 0,
      seq: i7.seq,
      reason: i7.reason,
      ok: true,
      result: "exists",
      wallNowMs: ORDER_T0_MS + 30,
    });
    expect(r7Inspect.commands).toEqual([]);
    const r7Fence = step(r7Inspect.state, {
      type: "fence_result",
      laneIndex: 0,
      watchGen: f7.watchGen,
      ok: true,
      fence: null,
      wallNowMs: ORDER_T0_MS + 40,
    });
    expect(r7Fence.commands.some((c) => c.type === "exit" && c.code === 0)).toBe(true);
  });

  test("PR227-R2: pendingObs retry/non-matching/stall-clear, queued batch fallback, and confirm_status for ambiguous watch(null)", () => {
    let s1a = createInitialState({
      targetStatus: "done",
      any: false,
      timeoutMs: 5000,
      startWallMs: ORDER_T0_MS,
      lanes: [{ name: "retry-fence", session: "s1a" }],
    });
    const t1a0 = step(s1a, { type: "tick", monoNowMs: 0, wallNowMs: ORDER_T0_MS });
    s1a = t1a0.state;
    const f1a0 = t1a0.commands.find((c) => c.type === "read_fence");
    s1a = step(s1a, { type: "watch", laneIndex: 0, watchGen: 0, seen: makeObs("done", ORDER_T0_MS + 10), wallNowMs: ORDER_T0_MS + 10 }).state;
    const r1aNull = step(s1a, { type: "watch", laneIndex: 0, watchGen: 0, seen: null, wallNowMs: ORDER_T0_MS + 20 });
    s1a = r1aNull.state;
    const i1a = r1aNull.commands.find((c) => c.type === "inspect_path");
    const r1aExists = step(s1a, { type: "inspect_result", laneIndex: 0, seq: i1a.seq, reason: i1a.reason, ok: true, result: "exists", wallNowMs: ORDER_T0_MS + 30 });
    expect(r1aExists.commands).toEqual([]);
    const r1aFenceFail = step(r1aExists.state, { type: "fence_result", laneIndex: 0, watchGen: f1a0.watchGen, ok: false, wallNowMs: ORDER_T0_MS + 40 });
    expect(r1aFenceFail.commands).toEqual([]);
    const t1a1 = step(r1aFenceFail.state, { type: "tick", monoNowMs: 2000, wallNowMs: ORDER_T0_MS + 2000 });
    const f1a1 = t1a1.commands.find((c) => c.type === "read_fence");
    expect(f1a1).toBeDefined();
    const r1aFenceOk = step(t1a1.state, { type: "fence_result", laneIndex: 0, watchGen: f1a1.watchGen, ok: true, fence: null, wallNowMs: ORDER_T0_MS + 2010 });
    expect(r1aFenceOk.commands.some((c) => c.type === "exit" && c.code === 0)).toBe(true);

    let s1b = createInitialState({
      targetStatus: "done",
      any: false,
      timeoutMs: undefined,
      startWallMs: ORDER_T0_MS,
      lanes: [{ name: "non-match-buf", session: "s1b" }],
    });
    s1b = step(s1b, { type: "tick", monoNowMs: 0, wallNowMs: ORDER_T0_MS }).state;
    s1b = step(s1b, { type: "watch", laneIndex: 0, watchGen: 0, seen: makeObs("working", ORDER_T0_MS + 10), wallNowMs: ORDER_T0_MS + 10 }).state;
    const r1bNull = step(s1b, { type: "watch", laneIndex: 0, watchGen: 0, seen: null, wallNowMs: ORDER_T0_MS + 20 });
    const i1b = r1bNull.commands.find((c) => c.type === "inspect_path");
    const r1bExists = step(r1bNull.state, { type: "inspect_result", laneIndex: 0, seq: i1b.seq, reason: i1b.reason, ok: true, result: "exists", wallNowMs: ORDER_T0_MS + 30 });
    expect(r1bExists.commands.some((c) => c.type === "exit" && c.code === 3)).toBe(true);

    let s1c = createInitialState({
      targetStatus: "done",
      any: false,
      timeoutMs: 60_000,
      startWallMs: ORDER_T0_MS + 35_000,
      lanes: [{ name: "stall-clear", session: "s1c", launch: { at: new Date(ORDER_T0_MS).toISOString(), prompted: true } }],
    });
    const t1c = step(s1c, { type: "tick", monoNowMs: 0, wallNowMs: ORDER_T0_MS + 35_000 });
    s1c = t1c.state;
    const f1c = t1c.commands.find((c) => c.type === "read_fence");
    s1c = step(s1c, {
      type: "watch",
      laneIndex: 0,
      watchGen: 0,
      seen: { state: "idle", changedAt: null, activeAt: null, now: new Date(ORDER_T0_MS + 35_010).toISOString() },
      wallNowMs: ORDER_T0_MS + 35_010,
    }).state;
    s1c = step(s1c, {
      type: "watch",
      laneIndex: 0,
      watchGen: 0,
      seen: {
        state: "working",
        changedAt: new Date(ORDER_T0_MS + 35_000).toISOString(),
        activeAt: new Date(ORDER_T0_MS + 35_020).toISOString(),
        now: new Date(ORDER_T0_MS + 35_020).toISOString(),
      },
      wallNowMs: ORDER_T0_MS + 35_020,
    }).state;
    const r1cFence = step(s1c, {
      type: "fence_result",
      laneIndex: 0,
      watchGen: f1c.watchGen,
      ok: true,
      fence: {
        at: new Date(ORDER_T0_MS + 35_000).toISOString(),
        state: "done",
        changedAt: new Date(ORDER_T0_MS + 35_000).toISOString(),
      },
      wallNowMs: ORDER_T0_MS + 35_030,
    });
    expect(r1cFence.state.lanes[0].phase).toBe("watching");
    expect(r1cFence.commands).toEqual([]);

    let s3 = createInitialState({
      targetStatus: "done",
      any: false,
      timeoutMs: 5000,
      startWallMs: ORDER_T0_MS,
      lanes: [{ name: "confirm-null", session: "s3" }],
    });
    const t3 = step(s3, { type: "tick", monoNowMs: 0, wallNowMs: ORDER_T0_MS });
    s3 = t3.state;
    const p3 = t3.commands.find((c) => c.type === "start_poll_round").lanes[0].seq;
    const f3 = t3.commands.find((c) => c.type === "read_fence");
    s3 = step(s3, { type: "fence_result", laneIndex: 0, watchGen: f3.watchGen, ok: true, fence: null, wallNowMs: ORDER_T0_MS + 5 }).state;
    const r3Poll = step(s3, { type: "status_result", laneIndex: 0, seq: p3, ok: true, seen: makeObs("working", ORDER_T0_MS + 10), wallNowMs: ORDER_T0_MS + 10 });
    expect(r3Poll.commands.some((c) => c.type === "stop_watch")).toBe(false);
    expect(r3Poll.state.lanes[0].watchGen).toBe(0);
    const r3WatchNull = step(r3Poll.state, { type: "watch", laneIndex: 0, watchGen: 0, seen: null, wallNowMs: ORDER_T0_MS + 20 });
    const confirmCmd = r3WatchNull.commands.find((c) => c.type === "confirm_status");
    expect(confirmCmd).toBeDefined();
    expect(r3WatchNull.commands.some((c) => c.type === "inspect_path")).toBe(false);
    const r3StillAlive = step(r3WatchNull.state, { type: "confirm_result", laneIndex: 0, seq: confirmCmd.seq, ok: true, seen: makeObs("working", ORDER_T0_MS + 30), wallNowMs: ORDER_T0_MS + 30 });
    expect(r3StillAlive.state.lanes[0].phase).toBe("watching");
    expect(r3StillAlive.commands).toEqual([]);

    let sPartial = createInitialState({
      targetStatus: "done",
      any: true,
      timeoutMs: undefined,
      startWallMs: ORDER_T0_MS + 35_000,
      lanes: [
        { name: "staller", session: "sa", launch: { at: new Date(ORDER_T0_MS).toISOString(), prompted: true } },
        { name: "missing-b", session: "sb" },
      ],
    });
    const tP = step(sPartial, { type: "tick", monoNowMs: 0, wallNowMs: ORDER_T0_MS + 35_000 });
    sPartial = tP.state;
    const pP = tP.commands.find((c) => c.type === "start_poll_round").lanes;
    for (const fc of tP.commands.filter((c) => c.type === "read_fence")) {
      sPartial = step(sPartial, { type: "fence_result", laneIndex: fc.laneIndex, watchGen: fc.watchGen, ok: true, fence: null, wallNowMs: ORDER_T0_MS + 35_005 }).state;
    }
    sPartial = step(sPartial, { type: "watch", laneIndex: 1, watchGen: 0, seen: makeObs("working", ORDER_T0_MS + 35_010), wallNowMs: ORDER_T0_MS + 35_010 }).state;
    const rPartial = step(sPartial, {
      type: "status_batch",
      items: [
        {
          laneIndex: 0,
          seq: pP[0].seq,
          ok: true,
          seen: { state: "idle", changedAt: null, activeAt: null, now: new Date(ORDER_T0_MS + 35_020).toISOString() },
        },
      ],
      fallbackItems: [{ laneIndex: 1, seq: pP[1].seq, sessionGen: 0 }],
      wallNowMs: ORDER_T0_MS + 35_020,
    });
    expect(rPartial.commands.some((c) => c.type === "exit")).toBe(false);
    const fbCmd = rPartial.commands.find((c) => c.type === "poll_lanes_fallback");
    expect(fbCmd).toBeDefined();
    expect(fbCmd.lanes).toHaveLength(1);
    expect(fbCmd.lanes[0].laneIndex).toBe(1);
    expect(fbCmd.lanes[0].seq).toBeGreaterThan(sPartial.lanes[1].lastSeq);
    const rPartialDone = step(rPartial.state, {
      type: "status_result",
      laneIndex: 1,
      seq: fbCmd.lanes[0].seq,
      ok: true,
      seen: makeObs("done", ORDER_T0_MS + 35_030),
      wallNowMs: ORDER_T0_MS + 35_030,
    });
    expect(rPartialDone.commands.some((c) => c.type === "exit" && c.code === 0)).toBe(true);

    let sFifo = createInitialState({
      targetStatus: "done",
      any: false,
      timeoutMs: 4000,
      startWallMs: ORDER_T0_MS,
      lanes: [{ name: "tmux-fifo", session: "sf", mux: "tmux" }],
    });
    const tFifo0 = step(sFifo, { type: "tick", monoNowMs: 0, wallNowMs: ORDER_T0_MS });
    const pFifo0 = tFifo0.commands.find((c) => c.type === "start_poll_round").lanes[0].seq;
    const rFifoWatchNull = step(tFifo0.state, { type: "watch", laneIndex: 0, watchGen: 0, seen: null, wallNowMs: ORDER_T0_MS + 10 });
    expect(rFifoWatchNull.state.lanes[0].lastSeq).toBe(tFifo0.state.lanes[0].watchStartSeq);
    const rFifoPollClaude = step(rFifoWatchNull.state, {
      type: "status_result",
      laneIndex: 0,
      seq: pFifo0,
      ok: true,
      seen: makeObs("working", ORDER_T0_MS + 20),
      wallNowMs: ORDER_T0_MS + 20,
    });
    expect(rFifoPollClaude.state.lanes[0].seenAgent).toBe(true);
  });
});

/** @type {string[]} */
const tempRoots = [];

afterEach(async () => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

/**
 * @template [T=void]
 * @returns {{ promise: Promise<T>, resolve: (value: T) => void, reject: (err?: unknown) => void }}
 */
function createDeferred() {
  /** @type {(value: T) => void} */
  let resolve = () => {};
  /** @type {(err?: unknown) => void} */
  let reject = () => {};
  /** @type {Promise<T>} */
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/**
 * @param {number} [rounds]
 */
async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}

/**
 * @param {number} startWallMs
 */
function createVirtualClock(startWallMs) {
  let monoMs = 0;
  let wallMs = startWallMs;
  let nextId = 1;
  /** @type {Array<{ id: number, at: number, fn: () => void, cancelled: boolean }>} */
  const timers = [];

  const clock = {
    nowMs: () => monoMs,
    wallNowMs: () => wallMs,
    nowDate: () => new Date(wallMs),
    /**
     * @param {number} delayMs
     * @param {() => void} fn
     */
    setTimer(delayMs, fn) {
      const entry = {
        id: nextId++,
        at: monoMs + Math.max(0, delayMs),
        fn,
        cancelled: false,
      };
      timers.push(entry);
      return () => {
        entry.cancelled = true;
      };
    },
    /** @param {number} nextWallMs */
    setWallMs(nextWallMs) {
      wallMs = nextWallMs;
    },
    /** @param {number} ms */
    advanceWallOnly(ms) {
      wallMs += ms;
    },
    async advanceBy(ms) {
      const target = monoMs + ms;
      while (true) {
        let nextIdx = -1;
        for (let i = 0; i < timers.length; i++) {
          const t = timers[i];
          if (t.cancelled) continue;
          if (t.at <= target) {
            if (
              nextIdx === -1 ||
              t.at < timers[nextIdx].at ||
              (t.at === timers[nextIdx].at && t.id < timers[nextIdx].id)
            ) {
              nextIdx = i;
            }
          }
        }
        if (nextIdx === -1) break;
        const [entry] = timers.splice(nextIdx, 1);
        if (entry.cancelled) continue;
        const delta = Math.max(0, entry.at - monoMs);
        monoMs = entry.at;
        wallMs += delta;
        entry.fn();
        await flushMicrotasks();
      }
      if (target > monoMs) {
        wallMs += target - monoMs;
        monoMs = target;
      }
      await flushMicrotasks();
    },
  };
  return clock;
}

/**
 * @param {import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Io} base
 * @param {{
 *   onRead?: (hostPath: string, orig: () => Promise<string | null>) => Promise<string | null>,
 *   onExec?: (argv: string[], execOpts: any, orig: () => Promise<{ code: number, stdout: string, stderr: string }>) => Promise<{ code: number, stdout: string, stderr: string }>,
 * }} hooks
 * @returns {import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Io}
 */
function wrapIo(base, hooks) {
  return {
    os: base.os,
    put: (l, h) => base.put(l, h),
    shellArgv: (t) => base.shellArgv(t),
    read: (hostPath) =>
      hooks.onRead ? hooks.onRead(hostPath, () => base.read(hostPath)) : base.read(hostPath),
    exec: (argv, execOpts) =>
      hooks.onExec
        ? hooks.onExec(argv, execOpts, () => base.exec(argv, execOpts))
        : base.exec(argv, execOpts),
  };
}

/**
 * @param {string} prefix
 * @returns {Promise<string>}
 */
async function makeTempDir(prefix = "lane-wait-") {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

/**
 * @param {string} repoDir
 */
async function initGitRepo(repoDir) {
  await mkdir(repoDir, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["commit", "--allow-empty", "-m", "init"], { cwd: repoDir, stdio: "ignore" });
}

/**
 * @param {string} repoDir
 * @param {string} wtPath
 * @param {string} branch
 */
function gitWorktreeAdd(repoDir, wtPath, branch) {
  execFileSync("git", ["worktree", "add", "-b", branch, wtPath], { cwd: repoDir, stdio: "ignore" });
}

/**
 * @param {string} repoDir
 * @param {string} wtPath
 */
function gitWorktreeRemove(repoDir, wtPath) {
  execFileSync("git", ["worktree", "remove", "--force", wtPath], { cwd: repoDir, stdio: "ignore" });
}

/**
 * @param {{
 *   cwd: string,
 *   rootDir: string,
 *   driver: ReturnType<typeof createTestDriver>,
 *   now?: () => Date,
 *   clock?: ReturnType<typeof createVirtualClock>,
 *   ioFor?: import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Context["ioFor"],
 *   driverFor?: import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Context["driverFor"],
 * }} opts
 */
function makeContext(opts) {
  let stdoutText = "";
  let stderrText = "";
  const ctx = defaultContext({
    cwd: opts.cwd,
    home: opts.rootDir,
    dirs: {
      config: join(opts.rootDir, "config"),
      state: join(opts.rootDir, "state"),
    },
    stdout: {
      write(chunk) {
        stdoutText += chunk;
      },
    },
    stderr: {
      write(chunk) {
        stderrText += chunk;
      },
    },
    now: opts.now ?? (opts.clock ? opts.clock.nowDate : () => new Date()),
    driverFor: opts.driverFor ?? (async () => opts.driver),
    ioFor: opts.ioFor,
  });
  if (opts.clock) {
    /** @type {Record<symbol, unknown>} */ (/** @type {unknown} */ (ctx))[WAIT_CLOCK] = opts.clock;
  }
  return {
    ctx,
    getStdout: () => stdoutText,
    getStderr: () => stderrText,
  };
}

/**
 * @param {{
 *   handle: string,
 *   project: string,
 *   host?: string,
 *   worktree: string,
 *   branch: string,
 *   session: string | null,
 *   launch?: { at: string, prompted: boolean } | null,
 * }} opts
 * @returns {import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Lane}
 */
function makeLaneRecord(opts) {
  return {
    handle: opts.handle,
    project: opts.project,
    host: opts.host ?? "local",
    mux: "rex",
    worktree: opts.worktree,
    branch: opts.branch,
    base: "main",
    agent: "stub",
    session: opts.session,
    launch: opts.launch ?? null,
    epoch: "test-epoch-1",
    extraWindows: [],
    mode: "window",
    target: null,
    parentSession: null,
    headless: false,
    homecoming: null,
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

/**
 * @param {ReturnType<typeof createTestDriver>} driver
 * @param {string} name
 * @param {string} cwd
 * @param {string | null} [host]
 */
async function openAgentSession(driver, name, cwd, host = null) {
  return driver.open(host, {
    name,
    cwd,
    windows: [{ panes: [{ run: "stub-agent", agent: true }] }],
    mode: "window",
    focus: false,
  });
}

describe("lane wait", () => {
  test("reaches default done, explicit working, explicit waiting, and rejects invalid --status with exit 1", async () => {
    const root = await makeTempDir();
    const repo = join(root, "proj");
    await initGitRepo(repo);

    const vClock = createVirtualClock(Date.parse("2026-05-01T12:00:00.000Z"));
    const driver = createTestDriver({ now: vClock.nowDate });

    const wtDone = join(root, "wt-done");
    const wtWork = join(root, "wt-work");
    const wtWait = join(root, "wt-wait");
    gitWorktreeAdd(repo, wtDone, "feat-done");
    gitWorktreeAdd(repo, wtWork, "feat-work");
    gitWorktreeAdd(repo, wtWait, "feat-wait");

    const sDone = await openAgentSession(driver, "wt-done", wtDone);
    const sWork = await openAgentSession(driver, "wt-work", wtWork);
    const sWait = await openAgentSession(driver, "wt-wait", wtWait);
    driver.setStatus(sDone, { state: "done" });
    driver.setStatus(sWork, { state: "working" });
    driver.setStatus(sWait, { state: "blocked" });

    const { ctx } = makeContext({ cwd: repo, rootDir: root, driver, clock: vClock });
    await writeLane(ctx.local, makeLaneRecord({ handle: "wt-done", project: "proj", worktree: wtDone, branch: "feat-done", session: sDone }));
    await writeLane(ctx.local, makeLaneRecord({ handle: "wt-work", project: "proj", worktree: wtWork, branch: "feat-work", session: sWork }));
    await writeLane(ctx.local, makeLaneRecord({ handle: "wt-wait", project: "proj", worktree: wtWait, branch: "feat-wait", session: sWait }));

    const run1 = makeContext({ cwd: repo, rootDir: root, driver, clock: vClock });
    expect(await main(["wait", "wt-done", "wt-done"], run1.ctx)).toBe(0);
    expect(run1.getStdout()).toBe("");
    expect(run1.getStderr()).toBe("wt-done: done (0s)\n");

    const run2 = makeContext({ cwd: repo, rootDir: root, driver, clock: vClock });
    expect(await main(["wait", "--status", "working", "wt-work"], run2.ctx)).toBe(0);
    expect(run2.getStdout()).toBe("");
    expect(run2.getStderr()).toBe("wt-work: working (0s)\n");

    const run3 = makeContext({ cwd: repo, rootDir: root, driver, clock: vClock });
    expect(await main(["wait", "--status", "waiting", "wt-wait"], run3.ctx)).toBe(0);
    expect(run3.getStdout()).toBe("");
    expect(run3.getStderr()).toBe("wt-wait: waiting (0s)\n");

    const run4 = makeContext({ cwd: repo, rootDir: root, driver, clock: vClock });
    expect(await main(["wait", "--status", "bogus", "wt-done"], run4.ctx)).toBe(1);
    expect(run4.getStdout()).toBe("");
    expect(run4.getStderr()).toBe("Error: Invalid status 'bogus'. Must be: working, waiting, done\n");
  });

  test("waits for ALL lanes by default, stops querying reached lanes, and returns early with --any", async () => {
    const root = await makeTempDir();
    const repo = join(root, "proj");
    await initGitRepo(repo);

    const vClock = createVirtualClock(Date.parse("2026-05-01T12:00:00.000Z"));
    const driver = createTestDriver({ now: vClock.nowDate, statusMany: false });
    driver.watch = undefined;

    const wtA = join(root, "wt-a");
    const wtB = join(root, "wt-b");
    gitWorktreeAdd(repo, wtA, "feat-a");
    gitWorktreeAdd(repo, wtB, "feat-b");

    const sA = await openAgentSession(driver, "wt-a", wtA);
    const sB = await openAgentSession(driver, "wt-b", wtB);
    driver.setStatus(sA, { state: "done" });
    driver.setStatus(sB, { state: "working" });

    const setup = makeContext({ cwd: repo, rootDir: root, driver, clock: vClock });
    await writeLane(setup.ctx.local, makeLaneRecord({ handle: "wt-a", project: "proj", worktree: wtA, branch: "feat-a", session: sA }));
    await writeLane(setup.ctx.local, makeLaneRecord({ handle: "wt-b", project: "proj", worktree: wtB, branch: "feat-b", session: sB }));

    const runAny = makeContext({ cwd: repo, rootDir: root, driver, clock: vClock });
    expect(await main(["wait", "--any", "wt-a", "wt-b"], runAny.ctx)).toBe(0);
    expect(runAny.getStderr()).toBe("wt-a: done (0s)\n");

    driver.calls.status.length = 0;
    const round1Done = createDeferred();
    let seenB = 0;
    const origStatus = driver.status.bind(driver);
    driver.status = async (session) => {
      const res = await origStatus(session);
      if (session === sB) {
        seenB++;
        if (seenB === 1) round1Done.resolve();
      }
      return res;
    };
    let sentReadsAll = 0;
    const bothFencesDone = createDeferred();
    const ioAll = wrapIo(setup.ctx.local, {
      async onRead(hostPath, orig) {
        const res = await orig();
        if (hostPath.endsWith("/sent.json")) {
          sentReadsAll++;
          if (sentReadsAll === 2) bothFencesDone.resolve();
        }
        return res;
      },
    });

    const runAll = makeContext({ cwd: repo, rootDir: root, driver, clock: vClock, ioFor: async () => ioAll });
    const waitP = main(["wait", "wt-a", "wt-b"], runAll.ctx);
    await Promise.all([round1Done.promise, bothFencesDone.promise]);
    await flushMicrotasks();

    driver.setStatus(sB, { state: "done" });
    await vClock.advanceBy(2000);
    expect(await waitP).toBe(0);

    expect(runAll.getStderr()).toContain("wt-a: done (0s)\n");
    expect(runAll.getStderr()).toContain("wt-b: done (2s)\n");

    const aCalls = driver.calls.status.filter((c) => c.session === sA).length;
    const bCalls = driver.calls.status.filter((c) => c.session === sB).length;
    expect(aCalls).toBe(1);
    expect(bCalls).toBe(2);
  });

  test("exit codes: 1 (timeout, unknown, ambiguous NOT 4), 2 (usage, bad timeout), 3 (exited), 4 (stalled) and --any beats stall", async () => {
    const root = await makeTempDir();
    const repo = join(root, "proj");
    await initGitRepo(repo);

    const baseTime = Date.parse("2026-05-01T12:00:00.000Z");
    const vClock = createVirtualClock(baseTime);
    const driver = createTestDriver({ now: vClock.nowDate });

    const wt1 = join(root, "wt-1");
    const wt2 = join(root, "wt-2");
    gitWorktreeAdd(repo, wt1, "feat-1");
    gitWorktreeAdd(repo, wt2, "feat-2");

    const s1 = await openAgentSession(driver, "wt-1", wt1);
    const s2 = await openAgentSession(driver, "wt-2", wt2);
    driver.setStatus(s1, { state: "working" });
    driver.setStatus(s2, { state: "done" });

    const setup = makeContext({ cwd: repo, rootDir: root, driver, clock: vClock });
    await writeLane(setup.ctx.local, makeLaneRecord({ handle: "wt-1", project: "proj", worktree: wt1, branch: "feat-1", session: s1 }));
    await writeLane(setup.ctx.local, makeLaneRecord({ handle: "wt-2", project: "proj", worktree: wt2, branch: "feat-2", session: s2 }));

    const runMissingPos = makeContext({ cwd: repo, rootDir: root, driver, clock: vClock });
    expect(await main(["wait"], runMissingPos.ctx)).toBe(2);

    for (const bad of ["abc", "-1", "1.5", ""]) {
      const runBadTimeout = makeContext({ cwd: repo, rootDir: root, driver, clock: vClock });
      expect(await main(["wait", `--timeout=${bad}`, "wt-1"], runBadTimeout.ctx)).toBe(2);
    }

    const runUnknown = makeContext({ cwd: repo, rootDir: root, driver, clock: vClock });
    expect(await main(["wait", "does-not-exist"], runUnknown.ctx)).toBe(1);
    expect(runUnknown.getStderr()).toContain("Error:");

    const repoA = join(root, "repo-a");
    const repoB = join(root, "repo-b");
    await initGitRepo(repoA);
    await initGitRepo(repoB);
    const wtAmbA = join(root, "amb-a");
    const wtAmbB = join(root, "amb-b");
    gitWorktreeAdd(repoA, wtAmbA, "shared");
    gitWorktreeAdd(repoB, wtAmbB, "shared");
    const laneAmbA = makeLaneRecord({ handle: "dup", project: "org/repo-a", worktree: wtAmbA, branch: "shared", session: null });
    const laneAmbB = makeLaneRecord({ handle: "dup", project: "org/repo-b", worktree: wtAmbB, branch: "shared", session: null });
    await writeLane(setup.ctx.local, laneAmbA);
    await writeLane(setup.ctx.local, laneAmbB);
    await writePointer(setup.ctx, laneAmbA);
    await writePointer(setup.ctx, laneAmbB);

    const runAmbig = makeContext({ cwd: repo, rootDir: root, driver, clock: vClock });
    expect(await main(["wait", "dup"], runAmbig.ctx)).toBe(1);
    expect(runAmbig.getStderr()).toContain("Error: Ambiguous target 'dup'");

    const runTimeout = makeContext({ cwd: repo, rootDir: root, driver, clock: vClock });
    expect(await main(["wait", "--timeout", "0", "wt-2", "wt-1"], runTimeout.ctx)).toBe(1);
    expect(runTimeout.getStderr()).toContain("wt-2: done (0s)\n");
    expect(runTimeout.getStderr()).toContain("Timeout waiting for: wt-1\n");

    const polledOnce = createDeferred();
    const origStatusMany = driver.statusMany.bind(driver);
    driver.statusMany = async (sessions) => {
      const res = await origStatusMany(sessions);
      polledOnce.resolve();
      return res;
    };
    const runExited = makeContext({ cwd: repo, rootDir: root, driver, clock: vClock });
    const exitP = main(["wait", "wt-1"], runExited.ctx);
    await polledOnce.promise;
    await flushMicrotasks();
    driver.exitProgram(s1);
    expect(await exitP).toBe(3);
    expect(runExited.getStderr()).toBe("wt-1: agent exited unexpectedly\n");
    driver.statusMany = origStatusMany;

    const wtStall = join(root, "wt-stall");
    gitWorktreeAdd(repo, wtStall, "feat-stall");
    const sStall = await openAgentSession(driver, "wt-stall", wtStall);
    await writeLane(
      setup.ctx.local,
      makeLaneRecord({
        handle: "wt-stall",
        project: "proj",
        worktree: wtStall,
        branch: "feat-stall",
        session: sStall,
        launch: { at: new Date(baseTime - 35_000).toISOString(), prompted: true },
      }),
    );

    const runStall = makeContext({ cwd: repo, rootDir: root, driver, clock: vClock });
    expect(await main(["wait", "wt-stall"], runStall.ctx)).toBe(4);
    expect(runStall.getStderr()).toBe(
      "wt-stall: stalled: no status hook 30s after launch. Run `lane capture wt-stall` to see its screen, and answer any prompt with `lane send wt-stall`.\n",
    );

    const runAnyBeatsStall = makeContext({ cwd: repo, rootDir: root, driver, clock: vClock });
    expect(await main(["wait", "--any", "wt-stall", "wt-2"], runAnyBeatsStall.ctx)).toBe(0);
    expect(runAnyBeatsStall.getStderr()).toBe("wt-2: done (0s)\n");
  });

  test("never refuses session:null or initial status:null and waits until agent appears", async () => {
    const root = await makeTempDir();
    const repo = join(root, "proj");
    await initGitRepo(repo);

    const vClock1 = createVirtualClock(Date.parse("2026-05-01T12:00:00.000Z"));
    const driver = createTestDriver({ now: vClock1.nowDate });
    const setup = makeContext({ cwd: repo, rootDir: root, driver, clock: vClock1 });

    const wtUnattached = join(root, "wt-unattached");
    gitWorktreeAdd(repo, wtUnattached, "feat-unattached");
    await writeLane(
      setup.ctx.local,
      makeLaneRecord({
        handle: "wt-unattached",
        project: "proj",
        worktree: wtUnattached,
        branch: "feat-unattached",
        session: null,
      }),
    );

    let laneReads = 0;
    const firstLookupDone = createDeferred();
    const secondLookupDone = createDeferred();
    const obsIo = wrapIo(setup.ctx.local, {
      async onRead(hostPath, orig) {
        const res = await orig();
        if (hostPath.endsWith("/lane.json")) {
          laneReads++;
          if (laneReads === 1) firstLookupDone.resolve();
          if (laneReads === 2) secondLookupDone.resolve();
        }
        return res;
      },
    });
    const runUnattached = makeContext({
      cwd: repo,
      rootDir: root,
      driver,
      clock: vClock1,
      ioFor: async () => obsIo,
    });
    const waitUnattached = main(["wait", "wt-unattached"], runUnattached.ctx);
    await firstLookupDone.promise;
    await flushMicrotasks();

    const sNew = await openAgentSession(driver, "wt-unattached", wtUnattached);
    driver.setStatus(sNew, { state: "done" });
    await writeLane(
      setup.ctx.local,
      makeLaneRecord({
        handle: "wt-unattached",
        project: "proj",
        worktree: wtUnattached,
        branch: "feat-unattached",
        session: sNew,
      }),
    );
    await vClock1.advanceBy(2000);
    await secondLookupDone.promise;
    await flushMicrotasks();
    await vClock1.advanceBy(2000);
    expect(await waitUnattached).toBe(0);
    expect(runUnattached.getStderr()).toBe("wt-unattached: done (4s)\n");

    const vClock2 = createVirtualClock(Date.parse("2026-05-01T12:00:00.000Z"));
    const driver2 = createTestDriver({ now: vClock2.nowDate });
    const wtShellFirst = join(root, "wt-shell-first");
    gitWorktreeAdd(repo, wtShellFirst, "feat-shell-first");
    const sShell = await driver2.open(null, {
      name: "wt-shell-first",
      cwd: wtShellFirst,
      windows: [{ panes: [{}] }],
      mode: "window",
      focus: false,
    });
    await writeLane(
      setup.ctx.local,
      makeLaneRecord({
        handle: "wt-shell-first",
        project: "proj",
        worktree: wtShellFirst,
        branch: "feat-shell-first",
        session: sShell,
      }),
    );

    const shellPoll0 = createDeferred();
    const origStatusMany2 = driver2.statusMany.bind(driver2);
    driver2.statusMany = async (sessions) => {
      const res = await origStatusMany2(sessions);
      shellPoll0.resolve();
      return res;
    };
    const runShellFirst = makeContext({ cwd: repo, rootDir: root, driver: driver2, clock: vClock2 });
    const waitShell = main(["wait", "wt-shell-first"], runShellFirst.ctx);
    await shellPoll0.promise;
    await flushMicrotasks();
    driver2.setStatus(sShell, { state: "done" });
    await vClock2.advanceBy(2000);
    expect(await waitShell).toBe(0);
    expect(runShellFirst.getStderr()).toBe("wt-shell-first: done (2s)\n");
  });

  test("counts worktree removal as merged (local), removed (remote), and for unattached lanes", async () => {
    const root = await makeTempDir();
    const repo = join(root, "proj");
    await initGitRepo(repo);

    const vClock1 = createVirtualClock(Date.parse("2026-05-01T12:00:00.000Z"));
    const driver = createTestDriver({ now: vClock1.nowDate });
    const setup = makeContext({ cwd: repo, rootDir: root, driver, clock: vClock1 });

    const wtMerged = join(root, "wt-merged");
    gitWorktreeAdd(repo, wtMerged, "feat-merged");
    const sMerged = await openAgentSession(driver, "wt-merged", wtMerged);
    driver.setStatus(sMerged, { state: "working" });
    await writeLane(
      setup.ctx.local,
      makeLaneRecord({
        handle: "wt-merged",
        project: "proj",
        worktree: wtMerged,
        branch: "feat-merged",
        session: sMerged,
      }),
    );

    const seenWorking1 = createDeferred();
    const origBatch1 = driver.statusMany.bind(driver);
    driver.statusMany = async (sessions) => {
      const res = await origBatch1(sessions);
      seenWorking1.resolve();
      return res;
    };
    const runMerged = makeContext({ cwd: repo, rootDir: root, driver, clock: vClock1 });
    const waitMerged = main(["wait", "wt-merged"], runMerged.ctx);
    await seenWorking1.promise;
    await flushMicrotasks();
    vClock1.advanceWallOnly(3000);
    gitWorktreeRemove(repo, wtMerged);
    driver.exitProgram(sMerged);
    expect(await waitMerged).toBe(0);
    expect(runMerged.getStderr()).toBe("wt-merged: merged (3s)\n");
    driver.statusMany = origBatch1;

    const vClock2 = createVirtualClock(Date.parse("2026-05-01T12:00:00.000Z"));
    const driverRemote = createTestDriver({ now: vClock2.nowDate });
    const remoteRepo = join(root, "remote-proj");
    await initGitRepo(remoteRepo);
    const wtRemote = join(root, "wt-remote");
    gitWorktreeAdd(remoteRepo, wtRemote, "feat-remote");
    const sRemote = await openAgentSession(driverRemote, "wt-remote", wtRemote, "box-1");
    driverRemote.setStatus(sRemote, { state: "working" });
    const remoteLane = makeLaneRecord({
      handle: "wt-remote",
      project: "remote-proj",
      host: "box-1",
      worktree: wtRemote,
      branch: "feat-remote",
      session: sRemote,
    });
    await writeLane(setup.ctx.local, remoteLane);
    await writePointer(setup.ctx, remoteLane);

    const seenWorking2 = createDeferred();
    const origBatch2 = driverRemote.statusMany.bind(driverRemote);
    driverRemote.statusMany = async (sessions) => {
      const res = await origBatch2(sessions);
      seenWorking2.resolve();
      return res;
    };
    const runRemote = makeContext({
      cwd: repo,
      rootDir: root,
      driver: driverRemote,
      clock: vClock2,
      ioFor: async () => setup.ctx.local,
    });
    const waitRemote = main(["wait", "wt-remote"], runRemote.ctx);
    await seenWorking2.promise;
    await flushMicrotasks();
    vClock2.advanceWallOnly(4000);
    gitWorktreeRemove(remoteRepo, wtRemote);
    driverRemote.exitProgram(sRemote);
    expect(await waitRemote).toBe(0);
    expect(runRemote.getStderr()).toBe("wt-remote: removed (4s)\n");

    const vClock3 = createVirtualClock(Date.parse("2026-05-01T12:00:00.000Z"));
    const wtUnattachedRm = join(root, "wt-unattached-rm");
    gitWorktreeAdd(repo, wtUnattachedRm, "feat-unattached-rm");
    await writeLane(
      setup.ctx.local,
      makeLaneRecord({
        handle: "wt-unattached-rm",
        project: "proj",
        worktree: wtUnattachedRm,
        branch: "feat-unattached-rm",
        session: null,
      }),
    );

    const unattachedLookup0 = createDeferred();
    const unattachedIo = wrapIo(setup.ctx.local, {
      async onRead(hostPath, orig) {
        const res = await orig();
        if (hostPath.endsWith("/lane.json")) unattachedLookup0.resolve();
        return res;
      },
    });
    const runUnattachedRm = makeContext({
      cwd: repo,
      rootDir: root,
      driver,
      clock: vClock3,
      ioFor: async () => unattachedIo,
    });
    const waitUnattachedRm = main(["wait", "wt-unattached-rm"], runUnattachedRm.ctx);
    await unattachedLookup0.promise;
    await flushMicrotasks();
    gitWorktreeRemove(repo, wtUnattachedRm);
    await vClock3.advanceBy(2000);
    expect(await waitUnattachedRm).toBe(0);
    expect(runUnattachedRm.getStderr()).toBe("wt-unattached-rm: merged (2s)\n");
  });

  test("unreachable host during driver poll or inspectPath is not treated as gone and succeeds on recovery", async () => {
    const root = await makeTempDir();
    const repo = join(root, "proj");
    await initGitRepo(repo);

    const vClockA = createVirtualClock(Date.parse("2026-05-01T12:00:00.000Z"));
    const driver = createTestDriver({ now: vClockA.nowDate });
    const setup = makeContext({ cwd: repo, rootDir: root, driver, clock: vClockA });

    const remoteRepo = join(root, "remote-a");
    await initGitRepo(remoteRepo);
    const wtA = join(root, "wt-flaky-driver");
    gitWorktreeAdd(remoteRepo, wtA, "feat-flaky-driver");
    const sA = await openAgentSession(driver, "wt-flaky-driver", wtA, "box-a");
    driver.setStatus(sA, { state: "working" });
    const laneA = makeLaneRecord({
      handle: "wt-flaky-driver",
      project: "remote-a",
      host: "box-a",
      worktree: wtA,
      branch: "feat-flaky-driver",
      session: sA,
    });
    await writeLane(setup.ctx.local, laneA);
    await writePointer(setup.ctx, laneA);

    const firstPollFailed = createDeferred();
    let firstStatusSeen = false;
    const origStatusMany = driver.statusMany.bind(driver);
    driver.statusMany = async (sessions) => {
      if (!firstStatusSeen) {
        firstStatusSeen = true;
        driver.setUnreachable("box-a", true);
        firstPollFailed.resolve();
        throw new LaneError("error", 'host "box-a" is unreachable');
      }
      return origStatusMany(sessions);
    };

    const runA = makeContext({
      cwd: repo,
      rootDir: root,
      driver,
      clock: vClockA,
      ioFor: async () => setup.ctx.local,
    });
    const waitA = main(["wait", "wt-flaky-driver"], runA.ctx);
    await firstPollFailed.promise;
    await flushMicrotasks();

    driver.setUnreachable("box-a", false);
    vClockA.advanceWallOnly(2000);
    driver.setStatus(sA, { state: "done" });
    expect(await waitA).toBe(0);
    expect(runA.getStderr()).toBe("wt-flaky-driver: done (2s)\n");
    driver.statusMany = origStatusMany;

    const vClockB = createVirtualClock(Date.parse("2026-05-01T12:00:00.000Z"));
    const driverB = createTestDriver({ now: vClockB.nowDate });
    const wtB = join(root, "wt-flaky-inspect");
    gitWorktreeAdd(remoteRepo, wtB, "feat-flaky-inspect");
    const sB = await openAgentSession(driverB, "wt-flaky-inspect", wtB, "box-b");
    driverB.setStatus(sB, { state: "working" });
    const laneB = makeLaneRecord({
      handle: "wt-flaky-inspect",
      project: "remote-a",
      host: "box-b",
      worktree: wtB,
      branch: "feat-flaky-inspect",
      session: sB,
    });
    await writeLane(setup.ctx.local, laneB);
    await writePointer(setup.ctx, laneB);

    const pollB0Done = createDeferred();
    const origBatchB = driverB.statusMany.bind(driverB);
    driverB.statusMany = async (sessions) => {
      const res = await origBatchB(sessions);
      pollB0Done.resolve();
      return res;
    };

    let failInspectOnce = true;
    const inspectFailedOnce = createDeferred();
    const flakyIo = wrapIo(setup.ctx.local, {
      async onExec(argv, _execOpts, orig) {
        if (failInspectOnce && argv[0] === "node" && argv[1] === "-e" && argv[4] === wtB) {
          failInspectOnce = false;
          inspectFailedOnce.resolve();
          throw new LaneError("error", 'host "box-b" is unreachable');
        }
        return orig();
      },
    });

    const runB = makeContext({
      cwd: repo,
      rootDir: root,
      driver: driverB,
      clock: vClockB,
      ioFor: async (host) => (host === "box-b" ? flakyIo : setup.ctx.local),
    });

    const waitB = main(["wait", "wt-flaky-inspect"], runB.ctx);
    await pollB0Done.promise;
    await flushMicrotasks();

    driverB.exitProgram(sB);
    await inspectFailedOnce.promise;
    await flushMicrotasks();

    driverB.setStatus(sB, { state: "done" });
    await vClockB.advanceBy(2000);
    expect(await waitB).toBe(0);
    expect(failInspectOnce).toBe(false);
    expect(runB.getStderr()).toBe("wt-flaky-inspect: done (2s)\n");
  });

  test("honors turn fence from sent.json: ignores stale done, admits newer done, and lapses after 120s", async () => {
    const root = await makeTempDir();
    const repo = join(root, "proj");
    await initGitRepo(repo);

    const t0 = Date.parse("2026-05-01T12:00:00.000Z");
    const vClock = createVirtualClock(t0 + 10_000);
    const driver = createTestDriver({ now: vClock.nowDate });
    const setup = makeContext({ cwd: repo, rootDir: root, driver, clock: vClock });

    const wtFence = join(root, "wt-fence");
    gitWorktreeAdd(repo, wtFence, "feat-fence");
    const sFence = await openAgentSession(driver, "wt-fence", wtFence);
    driver.setStatus(sFence, {
      state: "done",
      changedAt: new Date(t0).toISOString(),
      now: new Date(t0 + 10_000).toISOString(),
    });
    await writeLane(
      setup.ctx.local,
      makeLaneRecord({
        handle: "wt-fence",
        project: "proj",
        worktree: wtFence,
        branch: "feat-fence",
        session: sFence,
      }),
    );
    await writeSent(setup.ctx.local, wtFence, {
      at: new Date(t0 + 5_000).toISOString(),
      state: "done",
      changedAt: new Date(t0).toISOString(),
    });

    const runStale = makeContext({ cwd: repo, rootDir: root, driver, clock: vClock });
    expect(await main(["wait", "--timeout", "0", "wt-fence"], runStale.ctx)).toBe(1);
    expect(runStale.getStderr()).toBe("Timeout waiting for: wt-fence\n");

    driver.setStatus(sFence, {
      state: "done",
      changedAt: new Date(t0 + 12_000).toISOString(),
      now: new Date(t0 + 12_000).toISOString(),
    });
    const runNewer = makeContext({ cwd: repo, rootDir: root, driver, clock: vClock });
    expect(await main(["wait", "--timeout", "0", "wt-fence"], runNewer.ctx)).toBe(0);
    expect(runNewer.getStderr()).toBe("wt-fence: done (0s)\n");

    driver.setStatus(sFence, {
      state: "done",
      changedAt: new Date(t0).toISOString(),
      now: new Date(t0 + 130_000).toISOString(),
    });
    vClock.setWallMs(t0 + 5_000 + 120_000);
    const runLapsed = makeContext({ cwd: repo, rootDir: root, driver, clock: vClock });
    expect(await main(["wait", "--timeout", "0", "wt-fence"], runLapsed.ctx)).toBe(0);
    expect(runLapsed.getStderr()).toBe("wt-fence: done (0s)\n");
  });

  test("15-lane counting-driver pacing and batching (status and statusMany in parallel, virtual 10s)", async () => {
    const root = await makeTempDir();
    const repo = join(root, "proj");
    await initGitRepo(repo);

    const vClockSingle = createVirtualClock(ORDER_T0_MS);
    const vClockBatch = createVirtualClock(ORDER_T0_MS);
    const driverSingle = createTestDriver({ now: vClockSingle.nowDate, statusMany: false });
    const driverBatch = createTestDriver({ now: vClockBatch.nowDate, statusMany: true });

    const setup = makeContext({ cwd: repo, rootDir: root, driver: driverSingle, clock: vClockSingle });

    /** @type {string[]} */
    const laneNames = [];
    const repoBatch = join(root, "proj-batch");
    await initGitRepo(repoBatch);

    for (let i = 1; i <= 15; i++) {
      const handle = `lane-${i}`;
      laneNames.push(handle);

      const wt1 = join(root, `single-${i}`);
      gitWorktreeAdd(repo, wt1, `branch-${i}`);
      const s1 = await openAgentSession(driverSingle, handle, wt1);
      driverSingle.setStatus(s1, { state: "working" });
      await writeLane(
        setup.ctx.local,
        makeLaneRecord({ handle, project: "proj", worktree: wt1, branch: `branch-${i}`, session: s1 }),
      );

      const wt2 = join(root, `batch-${i}`);
      gitWorktreeAdd(repoBatch, wt2, `branch-${i}`);
      const s2 = await openAgentSession(driverBatch, handle, wt2);
      driverBatch.setStatus(s2, { state: "working" });
      await writeLane(
        setup.ctx.local,
        makeLaneRecord({ handle, project: "proj-batch", worktree: wt2, branch: `branch-${i}`, session: s2 }),
      );
    }

    /** @type {Set<string>} */
    const singleBystanders = new Set();
    /** @type {Set<string>} */
    const batchBystanders = new Set();
    for (let b = 1; b <= 3; b++) {
      const bs1 = await openAgentSession(driverSingle, `bystander-${b}`, repo);
      driverSingle.setStatus(bs1, { state: "working" });
      singleBystanders.add(bs1);

      const bs2 = await openAgentSession(driverBatch, `bystander-${b}`, repoBatch);
      driverBatch.setStatus(bs2, { state: "working" });
      batchBystanders.add(bs2);
    }

    /** @type {number[]} */
    const singleCallTimes = [];
    const singleRound0 = createDeferred();
    const origSingleStatus = driverSingle.status.bind(driverSingle);
    driverSingle.status = async (session) => {
      singleCallTimes.push(vClockSingle.nowMs());
      const res = await origSingleStatus(session);
      if (singleCallTimes.length === 15) singleRound0.resolve();
      return res;
    };

    /** @type {number[]} */
    const batchCallTimes = [];
    const batchRound0 = createDeferred();
    const origBatchStatusMany = driverBatch.statusMany.bind(driverBatch);
    driverBatch.statusMany = async (sessions) => {
      batchCallTimes.push(vClockBatch.nowMs());
      const res = await origBatchStatusMany(sessions);
      if (batchCallTimes.length === 1) batchRound0.resolve();
      return res;
    };

    const runSingle = makeContext({ cwd: repo, rootDir: root, driver: driverSingle, clock: vClockSingle });
    const runBatch = makeContext({ cwd: repoBatch, rootDir: root, driver: driverBatch, clock: vClockBatch });

    const singleP = main(["wait", "--timeout", "10", ...laneNames], runSingle.ctx);
    const batchP = main(["wait", "--timeout", "10", ...laneNames], runBatch.ctx);

    await Promise.all([singleRound0.promise, batchRound0.promise]);
    await flushMicrotasks();

    for (let stepIdx = 0; stepIdx < 5; stepIdx++) {
      await Promise.all([vClockSingle.advanceBy(2000), vClockBatch.advanceBy(2000)]);
    }

    const [codeSingle, codeBatch] = await Promise.all([singleP, batchP]);

    expect(codeSingle).toBe(1);
    expect(codeBatch).toBe(1);

    expect(driverSingle.calls.status.length).toBeGreaterThanOrEqual(15);
    expect(driverSingle.calls.status.length).toBeLessThanOrEqual(90);
    expect(driverSingle.calls.statusMany.length).toBe(0);
    for (const call of driverSingle.calls.status) {
      expect(singleBystanders.has(call.session)).toBe(false);
    }

    /** @type {number[]} */
    const roundStarts = [];
    for (const ts of singleCallTimes) {
      if (roundStarts.length === 0 || ts - roundStarts[roundStarts.length - 1] >= 500) {
        roundStarts.push(ts);
      }
    }
    expect(roundStarts.length).toBeGreaterThanOrEqual(5);
    expect(roundStarts.length).toBeLessThanOrEqual(6);
    for (let i = 1; i < roundStarts.length; i++) {
      expect(roundStarts[i] - roundStarts[i - 1]).toBeGreaterThanOrEqual(2000);
    }

    expect(driverBatch.calls.statusMany.length).toBeGreaterThanOrEqual(5);
    expect(driverBatch.calls.statusMany.length).toBeLessThanOrEqual(6);
    expect(driverBatch.calls.status.length).toBe(0);
    for (const call of driverBatch.calls.statusMany) {
      expect(call.sessions.length).toBe(15);
      for (const s of call.sessions) {
        expect(batchBystanders.has(s)).toBe(false);
      }
    }
    for (let i = 1; i < batchCallTimes.length; i++) {
      expect(batchCallTimes[i] - batchCallTimes[i - 1]).toBeGreaterThanOrEqual(2000);
    }
  }, 20_000);

  const T0_MS = Date.parse("2026-06-01T12:00:00.000Z");

  async function createGitRepo(root) {
    const repo = join(root, "repo");
    await initGitRepo(repo);
    return repo;
  }

  function addGitWorktree(repo, name) {
    const wt = join(repo, "..", "wt", name);
    gitWorktreeAdd(repo, wt, name);
    return wt;
  }

  function openSession(driver, cwd, opts = {}) {
    const pane = opts.atShell ? { agent: true } : { run: "stub-agent", agent: true };
    return driver.open(null, {
      name: "lane-test",
      cwd,
      windows: [{ panes: [pane] }],
      mode: "window",
      focus: false,
    });
  }

  function makeLane(opts) {
    return makeLaneRecord({ project: "repo", ...opts });
  }

  test("preserves seenAgent across sibling merges, paces rapid merges >=2s, and retries failed inspectPath", async () => {
    const root = await makeTempDir();
    const repo = await createGitRepo(root);
    const vClock1 = createVirtualClock(T0_MS);

    const driver1 = createTestDriver({ now: vClock1.nowDate, statusMany: true });
    const setup1 = makeContext({ cwd: repo, rootDir: root, driver: driver1, clock: vClock1 });

    const wtA = addGitWorktree(repo, "wt-a");
    const wtB = addGitWorktree(repo, "wt-b");
    const sA = await openSession(driver1, wtA);
    const sB = await openSession(driver1, wtB);
    driver1.setStatus(sA, { state: "working", changedAt: vClock1.nowDate().toISOString() });
    driver1.setStatus(sB, { state: "working", changedAt: vClock1.nowDate().toISOString() });
    await writeLane(setup1.ctx.local, makeLane({ handle: "wt-a", worktree: wtA, branch: "wt-a", session: sA }));
    await writeLane(setup1.ctx.local, makeLane({ handle: "wt-b", worktree: wtB, branch: "wt-b", session: sB }));

    const poll0Done1 = createDeferred();
    const origBatch1 = driver1.statusMany.bind(driver1);
    driver1.statusMany = async (sessions) => {
      const res = await origBatch1(sessions);
      poll0Done1.resolve();
      return res;
    };
    const bInspectDone = createDeferred();
    const io1 = wrapIo(setup1.ctx.local, {
      async onExec(argv, _opts, orig) {
        const res = await orig();
        if (argv[0] === "node" && argv[1] === "-e" && argv[4] === wtB) bInspectDone.resolve();
        return res;
      },
    });
    const run1 = makeContext({ cwd: repo, rootDir: root, driver: driver1, clock: vClock1, ioFor: async () => io1 });
    const wait1 = main(["wait", "--timeout", "5", "wt-a", "wt-b"], run1.ctx);
    await poll0Done1.promise;
    await flushMicrotasks();

    vClock1.advanceWallOnly(1000);
    gitWorktreeRemove(repo, wtB);
    driver1.exitProgram(sB);
    await bInspectDone.promise;
    await flushMicrotasks();

    driver1.exitProgram(sA);
    expect(await wait1).toBe(3);
    expect(run1.getStderr()).toContain("wt-b: merged");
    expect(run1.getStderr()).toContain("wt-a: agent exited unexpectedly");

    const root2 = await makeTempDir();
    const repo2 = await createGitRepo(root2);
    const vClock2 = createVirtualClock(T0_MS);
    const driver2 = createTestDriver({ now: vClock2.nowDate, statusMany: true });
    const setup2 = makeContext({ cwd: repo2, rootDir: root2, driver: driver2, clock: vClock2 });
    const batchTimes = [];
    const poll0Done2 = createDeferred();
    const origBatch2 = driver2.statusMany.bind(driver2);
    driver2.statusMany = async (sessions) => {
      batchTimes.push(vClock2.nowMs());
      const res = await origBatch2(sessions);
      if (batchTimes.length === 1) poll0Done2.resolve();
      return res;
    };

    const names15 = [];
    const mergeEntries = [];
    for (let i = 1; i <= 15; i++) {
      const name = `m-${String(i).padStart(2, "0")}`;
      names15.push(name);
      const wt = addGitWorktree(repo2, name);
      const s = await openSession(driver2, wt);
      driver2.setStatus(s, { state: "working", changedAt: vClock2.nowDate().toISOString() });
      await writeLane(setup2.ctx.local, makeLane({ handle: name, worktree: wt, branch: name, session: s }));
      if (i <= 10) mergeEntries.push({ wt, s });
    }

    let mergedInspects = 0;
    const allTenInspected = createDeferred();
    const io2 = wrapIo(setup2.ctx.local, {
      async onExec(argv, _opts, orig) {
        const res = await orig();
        if (argv[0] === "node" && argv[1] === "-e") {
          mergedInspects++;
          if (mergedInspects === 10) allTenInspected.resolve();
        }
        return res;
      },
    });
    const run2 = makeContext({ cwd: repo2, rootDir: root2, driver: driver2, clock: vClock2, ioFor: async () => io2 });
    const wait2 = main(["wait", "--timeout", "5", ...names15], run2.ctx);
    await poll0Done2.promise;
    await flushMicrotasks();

    for (const m of mergeEntries) {
      await vClock2.advanceBy(100);
      gitWorktreeRemove(repo2, m.wt);
      driver2.exitProgram(m.s);
    }
    await allTenInspected.promise;
    await flushMicrotasks();

    await vClock2.advanceBy(4000);
    expect(await wait2).toBe(1);
    expect(run2.getStderr()).toContain("Timeout waiting for: m-11, m-12, m-13, m-14, m-15");
    expect(batchTimes.length).toBeLessThanOrEqual(4);
    for (let i = 1; i < batchTimes.length; i++) {
      expect(batchTimes[i] - batchTimes[i - 1]).toBeGreaterThanOrEqual(2000);
    }

    const root3 = await makeTempDir();
    const repo3 = await createGitRepo(root3);
    const vClock3 = createVirtualClock(T0_MS);
    const driver3 = createTestDriver({ now: vClock3.nowDate });
    const setup3 = makeContext({ cwd: repo3, rootDir: root3, driver: driver3, clock: vClock3 });
    const wtFlaky = addGitWorktree(repo3, "wt-retry-inspect");
    const sFlaky = await openSession(driver3, wtFlaky);
    driver3.setStatus(sFlaky, { state: "working", changedAt: vClock3.nowDate().toISOString() });
    await writeLane(
      setup3.ctx.local,
      makeLane({ handle: "wt-retry-inspect", worktree: wtFlaky, branch: "wt-retry-inspect", session: sFlaky }),
    );

    const poll0Done3 = createDeferred();
    const origBatch3 = driver3.statusMany.bind(driver3);
    driver3.statusMany = async (sessions) => {
      const res = await origBatch3(sessions);
      poll0Done3.resolve();
      return res;
    };

    let inspectCalls = 0;
    const firstInspectFailed = createDeferred();
    const retryIo = wrapIo(setup3.ctx.local, {
      async onExec(argv, _opts, orig) {
        if (argv[0] === "node" && argv[1] === "-e" && argv[4] === wtFlaky) {
          inspectCalls++;
          if (inspectCalls === 1) {
            firstInspectFailed.resolve();
            throw new LaneError("error", "transient unreachable");
          }
        }
        return orig();
      },
    });
    const run3 = makeContext({
      cwd: repo3,
      rootDir: root3,
      driver: driver3,
      clock: vClock3,
      ioFor: async () => retryIo,
    });
    const wait3 = main(["wait", "--timeout", "5", "wt-retry-inspect"], run3.ctx);
    await poll0Done3.promise;
    await flushMicrotasks();

    driver3.exitProgram(sFlaky);
    await firstInspectFailed.promise;
    await flushMicrotasks();

    await vClock3.advanceBy(2000);
    expect(await wait3).toBe(3);
    expect(inspectCalls).toBeGreaterThanOrEqual(2);
    expect(run3.getStderr()).toBe("wt-retry-inspect: agent exited unexpectedly\n");
  }, 20_000);

  test("--any prefers merged/removed lane over exited lane in the same gone pass regardless of CLI order", async () => {
    const root = await makeTempDir();
    const repo = await createGitRepo(root);
    const vClock = createVirtualClock(T0_MS);
    const driver = createTestDriver({ now: vClock.nowDate, statusMany: true });
    driver.watch = undefined;
    const setup = makeContext({ cwd: repo, rootDir: root, driver, clock: vClock });

    const wtAlpha = addGitWorktree(repo, "alpha");
    const wtBeta = addGitWorktree(repo, "beta");
    const sAlpha = await openSession(driver, wtAlpha);
    const sBeta = await openSession(driver, wtBeta);
    driver.setStatus(sAlpha, { state: "working", changedAt: vClock.nowDate().toISOString() });
    driver.setStatus(sBeta, { state: "working", changedAt: vClock.nowDate().toISOString() });
    await writeLane(setup.ctx.local, makeLane({ handle: "alpha", worktree: wtAlpha, branch: "alpha", session: sAlpha }));
    await writeLane(setup.ctx.local, makeLane({ handle: "beta", worktree: wtBeta, branch: "beta", session: sBeta }));

    const poll0Done = createDeferred();
    const origBatch = driver.statusMany.bind(driver);
    driver.statusMany = async (sessions) => {
      const res = await origBatch(sessions);
      poll0Done.resolve();
      return res;
    };

    const run = makeContext({ cwd: repo, rootDir: root, driver, clock: vClock });
    const waitP = main(["wait", "--any", "--timeout", "5", "alpha", "beta"], run.ctx);
    await poll0Done.promise;
    await flushMicrotasks();

    driver.exitProgram(sAlpha);
    gitWorktreeRemove(repo, wtBeta);
    driver.exitProgram(sBeta);
    await vClock.advanceBy(2000);

    expect(await waitP).toBe(0);
    expect(run.getStderr()).toContain("beta: merged (2s)");
    expect(run.getStderr()).not.toContain("exited unexpectedly");
  });

  test("attached lane with initial status:null detects worktree removal and session replacement", async () => {
    const root = await makeTempDir();
    const repo = await createGitRepo(root);
    const vClockRm = createVirtualClock(T0_MS);
    const driver = createTestDriver({ now: vClockRm.nowDate, statusMany: true });
    driver.watch = undefined;
    const setup = makeContext({ cwd: repo, rootDir: root, driver, clock: vClockRm });

    const wtRm = addGitWorktree(repo, "wt-null-rm");
    const sRm = await openSession(driver, wtRm, { atShell: true });
    await writeLane(setup.ctx.local, makeLane({ handle: "wt-null-rm", worktree: wtRm, branch: "wt-null-rm", session: sRm }));

    const lookup0Rm = createDeferred();
    const ioRm = wrapIo(setup.ctx.local, {
      async onRead(hostPath, orig) {
        const res = await orig();
        if (hostPath.endsWith("/lane.json")) lookup0Rm.resolve();
        return res;
      },
    });
    const runRm = makeContext({ cwd: repo, rootDir: root, driver, clock: vClockRm, ioFor: async () => ioRm });
    const waitRm = main(["wait", "--timeout", "5", "wt-null-rm"], runRm.ctx);
    await lookup0Rm.promise;
    await flushMicrotasks();

    gitWorktreeRemove(repo, wtRm);
    await vClockRm.advanceBy(2000);
    expect(await waitRm).toBe(0);
    expect(runRm.getStderr()).toBe("wt-null-rm: merged (2s)\n");

    const vClockRep = createVirtualClock(T0_MS);
    const driverRep = createTestDriver({ now: vClockRep.nowDate, statusMany: true });
    driverRep.watch = undefined;
    const wtRep = addGitWorktree(repo, "wt-null-rep");
    const sOld = await openSession(driverRep, wtRep, { atShell: true });
    const sNew = await openSession(driverRep, wtRep);
    driverRep.setStatus(sNew, { state: "done", changedAt: vClockRep.nowDate().toISOString() });
    await writeLane(setup.ctx.local, makeLane({ handle: "wt-null-rep", worktree: wtRep, branch: "wt-null-rep", session: sOld }));

    let repLaneReads = 0;
    const repLookup0 = createDeferred();
    const repLookup1 = createDeferred();
    const ioRep = wrapIo(setup.ctx.local, {
      async onRead(hostPath, orig) {
        const res = await orig();
        if (hostPath.endsWith("/lane.json")) {
          repLaneReads++;
          if (repLaneReads === 1) repLookup0.resolve();
          if (repLaneReads === 2) repLookup1.resolve();
        }
        return res;
      },
    });
    const runRep = makeContext({ cwd: repo, rootDir: root, driver: driverRep, clock: vClockRep, ioFor: async () => ioRep });
    const waitRep = main(["wait", "--timeout", "6", "wt-null-rep"], runRep.ctx);
    await repLookup0.promise;
    await flushMicrotasks();

    await writeLane(setup.ctx.local, makeLane({ handle: "wt-null-rep", worktree: wtRep, branch: "wt-null-rep", session: sNew }));
    await vClockRep.advanceBy(2000);
    await repLookup1.promise;
    await flushMicrotasks();
    await vClockRep.advanceBy(2000);
    expect(await waitRep).toBe(0);
    expect(runRep.getStderr()).toContain("wt-null-rep: done");
  });

  test("unattached lane attaching mid-wait honors sent.json fence, launch stall, and statusMany batching", async () => {
    const root = await makeTempDir();
    const repo = await createGitRepo(root);
    const vClock1 = createVirtualClock(T0_MS);
    const driver = createTestDriver({ now: vClock1.nowDate, statusMany: true });
    driver.watch = undefined;
    const setup = makeContext({ cwd: repo, rootDir: root, driver, clock: vClock1 });

    const wtFence = addGitWorktree(repo, "wt-att-fence");
    const sFence = await openSession(driver, wtFence);
    driver.setStatus(sFence, { state: "done", changedAt: new Date(T0_MS).toISOString(), now: new Date(T0_MS).toISOString() });
    await writeLane(setup.ctx.local, makeLane({ handle: "wt-att-fence", worktree: wtFence, branch: "wt-att-fence", session: null }));
    await writeSent(setup.ctx.local, wtFence, {
      at: new Date(T0_MS).toISOString(),
      state: "done",
      changedAt: new Date(T0_MS).toISOString(),
    });

    let fenceLaneReads = 0;
    const fenceLookup0 = createDeferred();
    const fenceReadSentDone = createDeferred();
    const ioFence = wrapIo(setup.ctx.local, {
      async onRead(hostPath, orig) {
        const res = await orig();
        if (hostPath.endsWith("/lane.json")) {
          fenceLaneReads++;
          if (fenceLaneReads === 1) fenceLookup0.resolve();
        }
        if (hostPath.endsWith("/sent.json")) fenceReadSentDone.resolve();
        return res;
      },
    });
    const runFence = makeContext({ cwd: repo, rootDir: root, driver, clock: vClock1, ioFor: async () => ioFence });
    const waitFence = main(["wait", "--timeout", "5", "wt-att-fence"], runFence.ctx);
    await fenceLookup0.promise;
    await flushMicrotasks();

    await writeLane(setup.ctx.local, makeLane({ handle: "wt-att-fence", worktree: wtFence, branch: "wt-att-fence", session: sFence }));
    await vClock1.advanceBy(2000);
    await fenceReadSentDone.promise;
    await flushMicrotasks();

    await vClock1.advanceBy(3000);
    expect(await waitFence).toBe(1);
    expect(runFence.getStderr()).toBe("Timeout waiting for: wt-att-fence\n");

    const vClock2 = createVirtualClock(T0_MS);
    const driver2 = createTestDriver({ now: vClock2.nowDate, statusMany: true });
    driver2.watch = undefined;
    const wtStall = addGitWorktree(repo, "wt-att-stall");
    const sStall = await openSession(driver2, wtStall);
    await writeLane(setup.ctx.local, makeLane({ handle: "wt-att-stall", worktree: wtStall, branch: "wt-att-stall", session: null }));

    const stallLookup0 = createDeferred();
    const stallFenceLoaded = createDeferred();
    const ioStall = wrapIo(setup.ctx.local, {
      async onRead(hostPath, orig) {
        const res = await orig();
        if (hostPath.endsWith("/lane.json")) stallLookup0.resolve();
        if (hostPath.endsWith("/sent.json")) stallFenceLoaded.resolve();
        return res;
      },
    });
    const runStall = makeContext({ cwd: repo, rootDir: root, driver: driver2, clock: vClock2, ioFor: async () => ioStall });
    const waitStall = main(["wait", "--timeout", "5", "wt-att-stall"], runStall.ctx);
    await stallLookup0.promise;
    await flushMicrotasks();

    await writeLane(
      setup.ctx.local,
      makeLane({
        handle: "wt-att-stall",
        worktree: wtStall,
        branch: "wt-att-stall",
        session: sStall,
        launch: { at: new Date(T0_MS - 35_000).toISOString(), prompted: true },
      }),
    );
    await vClock2.advanceBy(2000);
    await stallFenceLoaded.promise;
    await flushMicrotasks();

    await vClock2.advanceBy(2000);
    expect(await waitStall).toBe(4);
    expect(runStall.getStderr()).toContain("wt-att-stall: stalled:");

    const vClock3 = createVirtualClock(T0_MS);
    const driverBatch = createTestDriver({ now: vClock3.nowDate, statusMany: true });
    driverBatch.watch = undefined;
    const setupBatch = makeContext({ cwd: repo, rootDir: root, driver: driverBatch, clock: vClock3 });
    const wtB1 = addGitWorktree(repo, "wt-att-b1");
    const wtB2 = addGitWorktree(repo, "wt-att-b2");
    const sB1 = await openSession(driverBatch, wtB1);
    const sB2 = await openSession(driverBatch, wtB2);
    driverBatch.setStatus(sB1, { state: "done", changedAt: vClock3.nowDate().toISOString() });
    driverBatch.setStatus(sB2, { state: "done", changedAt: vClock3.nowDate().toISOString() });
    await writeLane(setupBatch.ctx.local, makeLane({ handle: "wt-att-b1", worktree: wtB1, branch: "wt-att-b1", session: null }));
    await writeLane(setupBatch.ctx.local, makeLane({ handle: "wt-att-b2", worktree: wtB2, branch: "wt-att-b2", session: null }));

    let batchLookups = 0;
    const bothLookup0 = createDeferred();
    let batchFences = 0;
    const bothFencesLoaded = createDeferred();
    const ioBatch = wrapIo(setupBatch.ctx.local, {
      async onRead(hostPath, orig) {
        const res = await orig();
        if (hostPath.endsWith("/lane.json")) {
          batchLookups++;
          if (batchLookups === 2) bothLookup0.resolve();
        }
        if (hostPath.endsWith("/sent.json")) {
          batchFences++;
          if (batchFences === 2) bothFencesLoaded.resolve();
        }
        return res;
      },
    });
    const runBatch = makeContext({ cwd: repo, rootDir: root, driver: driverBatch, clock: vClock3, ioFor: async () => ioBatch });
    const waitBatch = main(["wait", "--timeout", "5", "wt-att-b1", "wt-att-b2"], runBatch.ctx);
    await bothLookup0.promise;
    await flushMicrotasks();

    await writeLane(setupBatch.ctx.local, makeLane({ handle: "wt-att-b1", worktree: wtB1, branch: "wt-att-b1", session: sB1 }));
    await writeLane(setupBatch.ctx.local, makeLane({ handle: "wt-att-b2", worktree: wtB2, branch: "wt-att-b2", session: sB2 }));
    await vClock3.advanceBy(2000);
    await bothFencesLoaded.promise;
    await flushMicrotasks();

    await vClock3.advanceBy(2000);
    expect(await waitBatch).toBe(0);
    expect(driverBatch.calls.statusMany.length).toBe(1);
    expect(driverBatch.calls.statusMany[0].sessions.length).toBe(2);
    expect(driverBatch.calls.status.length).toBe(0);
  });

  test("failed readSent keeps lane unobserved instead of dropping fence, and slow readSent does not extend timeout", async () => {
    const root = await makeTempDir();
    const repo = await createGitRepo(root);
    const vClock1 = createVirtualClock(T0_MS);
    const driver = createTestDriver({ now: vClock1.nowDate });
    const setup = makeContext({ cwd: repo, rootDir: root, driver, clock: vClock1 });

    const wtErr = addGitWorktree(repo, "wt-sent-err");
    const sErr = await openSession(driver, wtErr);
    driver.setStatus(sErr, { state: "done", changedAt: new Date(T0_MS).toISOString(), now: new Date(T0_MS).toISOString() });
    await writeLane(setup.ctx.local, makeLane({ handle: "wt-sent-err", worktree: wtErr, branch: "wt-sent-err", session: sErr }));
    await writeSent(setup.ctx.local, wtErr, {
      at: new Date(T0_MS).toISOString(),
      state: "done",
      changedAt: new Date(T0_MS).toISOString(),
    });

    let sentReadAttempts = 0;
    const firstSentFailed = createDeferred();
    const secondSentRead = createDeferred();
    const flakySentIo = wrapIo(setup.ctx.local, {
      async onRead(hostPath, orig) {
        if (hostPath.endsWith("/sent.json")) {
          sentReadAttempts++;
          if (sentReadAttempts === 1) {
            firstSentFailed.resolve();
            throw new LaneError("error", "temporary transport error reading sent.json");
          }
          const res = await orig();
          secondSentRead.resolve();
          return res;
        }
        return orig();
      },
    });
    const runErr = makeContext({ cwd: repo, rootDir: root, driver, clock: vClock1, ioFor: async () => flakySentIo });
    const waitErr = main(["wait", "--timeout", "3", "wt-sent-err"], runErr.ctx);
    await firstSentFailed.promise;
    await flushMicrotasks();

    await vClock1.advanceBy(2000);
    await secondSentRead.promise;
    await flushMicrotasks();

    await vClock1.advanceBy(1000);
    expect(await waitErr).toBe(1);
    expect(sentReadAttempts).toBe(2);
    expect(runErr.getStderr()).toBe("Timeout waiting for: wt-sent-err\n");

    const vClock2 = createVirtualClock(T0_MS);
    const wtSlow = addGitWorktree(repo, "wt-sent-slow");
    const sSlow = await openSession(driver, wtSlow);
    driver.setStatus(sSlow, { state: "done", changedAt: new Date(T0_MS).toISOString() });
    await writeLane(setup.ctx.local, makeLane({ handle: "wt-sent-slow", worktree: wtSlow, branch: "wt-sent-slow", session: sSlow }));

    const sentStarted = createDeferred();
    const sentNever = createDeferred();
    const slowSentIo = wrapIo(setup.ctx.local, {
      async onRead(hostPath, orig) {
        if (hostPath.endsWith("/sent.json")) {
          sentStarted.resolve();
          await sentNever.promise;
        }
        return orig();
      },
    });
    const runSlow = makeContext({ cwd: repo, rootDir: root, driver, clock: vClock2, ioFor: async () => slowSentIo });
    const waitSlow = main(["wait", "--timeout", "1", "wt-sent-slow"], runSlow.ctx);
    await sentStarted.promise;
    await flushMicrotasks();

    await vClock2.advanceBy(1000);
    expect(await waitSlow).toBe(1);
    expect(runSlow.getStderr()).toBe("Timeout waiting for: wt-sent-slow\n");
  });

  test("ignores stale in-flight poll observations superseded by newer watch events", async () => {
    const root = await makeTempDir();
    const repo = await createGitRepo(root);

    const vClock1 = createVirtualClock(T0_MS);
    const driver1 = createTestDriver({ now: vClock1.nowDate, statusMany: false });
    const setup1 = makeContext({ cwd: repo, rootDir: root, driver: driver1, clock: vClock1 });
    const wt1 = addGitWorktree(repo, "wt-stale-null");
    const s1 = await openSession(driver1, wt1);
    await writeLane(setup1.ctx.local, makeLane({ handle: "wt-stale-null", worktree: wt1, branch: "wt-stale-null", session: s1 }));

    const poll1Started = createDeferred();
    const releasePoll1 = createDeferred();
    const origStatus1 = driver1.status.bind(driver1);
    let statusCall1 = 0;
    driver1.status = async (session) => {
      statusCall1++;
      if (statusCall1 === 1) {
        poll1Started.resolve();
        await releasePoll1.promise;
        return null;
      }
      return origStatus1(session);
    };
    const run1 = makeContext({ cwd: repo, rootDir: root, driver: driver1, clock: vClock1 });
    const wait1 = main(["wait", "--timeout", "4", "wt-stale-null"], run1.ctx);
    await poll1Started.promise;
    await flushMicrotasks();

    vClock1.advanceWallOnly(1000);
    driver1.setStatus(s1, { state: "working", now: vClock1.nowDate().toISOString() });
    await flushMicrotasks();
    releasePoll1.resolve();
    await flushMicrotasks();

    vClock1.advanceWallOnly(1000);
    driver1.setStatus(s1, { state: "done", now: vClock1.nowDate().toISOString() });
    expect(await wait1).toBe(0);
    expect(run1.getStderr()).toContain("wt-stale-null: done");

    const vClock2 = createVirtualClock(T0_MS);
    const driver2 = createTestDriver({ now: vClock2.nowDate, statusMany: false });
    const setup2 = makeContext({ cwd: repo, rootDir: root, driver: driver2, clock: vClock2 });
    const wt2 = addGitWorktree(repo, "wt-stale-stall");
    const s2 = await openSession(driver2, wt2);
    await writeLane(
      setup2.ctx.local,
      makeLane({
        handle: "wt-stale-stall",
        worktree: wt2,
        branch: "wt-stale-stall",
        session: s2,
        launch: { at: new Date(T0_MS - 35_000).toISOString(), prompted: true },
      }),
    );

    const poll2Started = createDeferred();
    const releasePoll2 = createDeferred();
    const origStatus2 = driver2.status.bind(driver2);
    let statusCall2 = 0;
    driver2.status = async (session) => {
      statusCall2++;
      if (statusCall2 === 1) {
        const olderIso = vClock2.nowDate().toISOString();
        poll2Started.resolve();
        await releasePoll2.promise;
        return { state: "idle", changedAt: null, activeAt: null, now: olderIso };
      }
      return origStatus2(session);
    };
    const run2 = makeContext({ cwd: repo, rootDir: root, driver: driver2, clock: vClock2 });
    const wait2 = main(["wait", "--timeout", "4", "wt-stale-stall"], run2.ctx);
    await poll2Started.promise;
    await flushMicrotasks();

    vClock2.advanceWallOnly(1000);
    driver2.setStatus(s2, { state: "working", now: vClock2.nowDate().toISOString() });
    await flushMicrotasks();
    releasePoll2.resolve();
    await flushMicrotasks();

    vClock2.advanceWallOnly(1000);
    driver2.setStatus(s2, { state: "done", now: vClock2.nowDate().toISOString() });
    expect(await wait2).toBe(0);
    expect(run2.getStderr()).toContain("wt-stale-stall: done");

    const vClock3 = createVirtualClock(T0_MS);
    const driver3 = createTestDriver({ now: vClock3.nowDate, statusMany: false });
    const setup3 = makeContext({ cwd: repo, rootDir: root, driver: driver3, clock: vClock3 });
    const wt3 = addGitWorktree(repo, "wt-stale-working");
    const s3 = await openSession(driver3, wt3);
    driver3.setStatus(s3, { state: "working", now: vClock3.nowDate().toISOString() });
    await writeLane(setup3.ctx.local, makeLane({ handle: "wt-stale-working", worktree: wt3, branch: "wt-stale-working", session: s3 }));

    const poll3Started = createDeferred();
    const releasePoll3 = createDeferred();
    const origStatus3 = driver3.status.bind(driver3);
    let statusCall3 = 0;
    driver3.status = async (session) => {
      statusCall3++;
      if (statusCall3 === 1) {
        const iso = vClock3.nowDate().toISOString();
        const snap = { state: "working", changedAt: iso, activeAt: iso, now: iso };
        poll3Started.resolve();
        await releasePoll3.promise;
        return snap;
      }
      return origStatus3(session);
    };
    const run3 = makeContext({ cwd: repo, rootDir: root, driver: driver3, clock: vClock3 });
    const wait3 = main(["wait", "--timeout", "4", "wt-stale-working"], run3.ctx);
    await poll3Started.promise;
    await flushMicrotasks();

    vClock3.advanceWallOnly(1000);
    gitWorktreeRemove(repo, wt3);
    driver3.exitProgram(s3);
    releasePoll3.resolve();
    expect(await wait3).toBe(0);
    expect(run3.getStderr()).toContain("wt-stale-working: merged");
  });

  test("timely watch completion beats deadline, --any beats slow peer and prints only one winner", async () => {
    const root = await makeTempDir();
    const repo = await createGitRepo(root);
    const vClock1 = createVirtualClock(T0_MS);

    const driver1 = createTestDriver({ now: vClock1.nowDate, statusMany: true });
    const setup1 = makeContext({ cwd: repo, rootDir: root, driver: driver1, clock: vClock1 });
    const wt1 = addGitWorktree(repo, "wt-watch-done");
    const s1 = await openSession(driver1, wt1);
    driver1.setStatus(s1, { state: "working", now: vClock1.nowDate().toISOString() });
    await writeLane(setup1.ctx.local, makeLane({ handle: "wt-watch-done", worktree: wt1, branch: "wt-watch-done", session: s1 }));

    const batch1Started = createDeferred();
    const batch1Never = createDeferred();
    driver1.statusMany = async () => {
      batch1Started.resolve();
      await batch1Never.promise;
      return new Map();
    };
    const run1 = makeContext({ cwd: repo, rootDir: root, driver: driver1, clock: vClock1 });
    const wait1 = main(["wait", "--timeout", "1", "wt-watch-done"], run1.ctx);
    await batch1Started.promise;
    await flushMicrotasks();

    driver1.setStatus(s1, { state: "done", now: vClock1.nowDate().toISOString() });
    expect(await wait1).toBe(0);
    expect(run1.getStderr()).toBe("wt-watch-done: done (0s)\n");

    const vClock2 = createVirtualClock(T0_MS);
    const driver2 = createTestDriver({ now: vClock2.nowDate, statusMany: false });
    const setup2 = makeContext({ cwd: repo, rootDir: root, driver: driver2, clock: vClock2 });
    const wtFast = addGitWorktree(repo, "wt-fast");
    const wtSlow = addGitWorktree(repo, "wt-slow");
    const sFast = await openSession(driver2, wtFast);
    const sSlow = await openSession(driver2, wtSlow);
    driver2.setStatus(sFast, { state: "done", now: vClock2.nowDate().toISOString() });
    driver2.setStatus(sSlow, { state: "done", now: vClock2.nowDate().toISOString() });
    await writeLane(setup2.ctx.local, makeLane({ handle: "wt-fast", worktree: wtFast, branch: "wt-fast", session: sFast }));
    await writeLane(setup2.ctx.local, makeLane({ handle: "wt-slow", worktree: wtSlow, branch: "wt-slow", session: sSlow }));

    const releaseSlow = createDeferred();
    const origStatus2 = driver2.status.bind(driver2);
    driver2.status = async (session) => {
      if (session === sSlow) {
        await releaseSlow.promise;
      }
      return origStatus2(session);
    };
    const run2 = makeContext({ cwd: repo, rootDir: root, driver: driver2, clock: vClock2 });
    expect(await main(["wait", "--any", "--timeout", "1", "wt-fast", "wt-slow"], run2.ctx)).toBe(0);
    expect(run2.getStderr()).toBe("wt-fast: done (0s)\n");
    releaseSlow.resolve();
    await flushMicrotasks();
    expect(run2.getStderr()).toBe("wt-fast: done (0s)\n");
  });

  test("watch stall and watch gone exit immediately without <2s repoll or post-return stderr output", async () => {
    const root = await makeTempDir();
    const repo = await createGitRepo(root);

    const vClockStall = createVirtualClock(T0_MS);
    const driverStall = createTestDriver({ now: vClockStall.nowDate, statusMany: true });
    const setupStall = makeContext({ cwd: repo, rootDir: root, driver: driverStall, clock: vClockStall });
    const wtStall = addGitWorktree(repo, "wt-w-stall");
    const sStall = await openSession(driverStall, wtStall);
    driverStall.setStatus(sStall, { state: "working", now: vClockStall.nowDate().toISOString() });
    await writeLane(
      setupStall.ctx.local,
      makeLane({
        handle: "wt-w-stall",
        worktree: wtStall,
        branch: "wt-w-stall",
        session: sStall,
        launch: { at: new Date(T0_MS - 35_000).toISOString(), prompted: true },
      }),
    );

    const stallPoll0 = createDeferred();
    const origBatchStall = driverStall.statusMany.bind(driverStall);
    driverStall.statusMany = async (sessions) => {
      const res = await origBatchStall(sessions);
      stallPoll0.resolve();
      return res;
    };
    const runStall = makeContext({ cwd: repo, rootDir: root, driver: driverStall, clock: vClockStall });
    const waitStall = main(["wait", "--timeout", "1", "wt-w-stall"], runStall.ctx);
    await stallPoll0.promise;
    await flushMicrotasks();

    driverStall.setStatus(sStall, { state: "idle", changedAt: null, activeAt: null, now: vClockStall.nowDate().toISOString() });
    expect(await waitStall).toBe(4);
    expect(driverStall.calls.statusMany.length).toBe(1);
    expect(runStall.getStderr()).toContain("wt-w-stall: stalled:");

    const vClockGone = createVirtualClock(T0_MS);
    const driverGone = createTestDriver({ now: vClockGone.nowDate, statusMany: true });
    const setupGone = makeContext({ cwd: repo, rootDir: root, driver: driverGone, clock: vClockGone });
    const wtGone = addGitWorktree(repo, "wt-w-gone");
    const sGone = await openSession(driverGone, wtGone);
    driverGone.setStatus(sGone, { state: "working", now: vClockGone.nowDate().toISOString() });
    await writeLane(setupGone.ctx.local, makeLane({ handle: "wt-w-gone", worktree: wtGone, branch: "wt-w-gone", session: sGone }));

    const gonePoll0 = createDeferred();
    const origBatchGone = driverGone.statusMany.bind(driverGone);
    driverGone.statusMany = async (sessions) => {
      const res = await origBatchGone(sessions);
      gonePoll0.resolve();
      return res;
    };
    const runGone = makeContext({ cwd: repo, rootDir: root, driver: driverGone, clock: vClockGone });
    const waitGone = main(["wait", "--timeout", "1", "wt-w-gone"], runGone.ctx);
    await gonePoll0.promise;
    await flushMicrotasks();

    driverGone.exitProgram(sGone);
    expect(await waitGone).toBe(3);
    expect(driverGone.calls.statusMany.length).toBe(1);
    expect(runGone.getStderr()).toBe("wt-w-gone: agent exited unexpectedly\n");

    const vClockLate = createVirtualClock(T0_MS);
    const driverLate = createTestDriver({ now: vClockLate.nowDate, statusMany: false });
    const setupLate = makeContext({ cwd: repo, rootDir: root, driver: driverLate, clock: vClockLate });
    const wtLateA = addGitWorktree(repo, "wt-late-a");
    const wtLateB = addGitWorktree(repo, "wt-late-b");
    const sLateA = await openSession(driverLate, wtLateA);
    const sLateB = await openSession(driverLate, wtLateB);
    driverLate.setStatus(sLateA, { state: "working", now: vClockLate.nowDate().toISOString() });
    driverLate.setStatus(sLateB, { state: "working", now: vClockLate.nowDate().toISOString() });
    await writeLane(setupLate.ctx.local, makeLane({ handle: "wt-late-a", worktree: wtLateA, branch: "wt-late-a", session: sLateA }));
    await writeLane(setupLate.ctx.local, makeLane({ handle: "wt-late-b", worktree: wtLateB, branch: "wt-late-b", session: sLateB }));

    let latePolls = 0;
    const lateBothPolled = createDeferred();
    const origStatusLate = driverLate.status.bind(driverLate);
    driverLate.status = async (session) => {
      const res = await origStatusLate(session);
      latePolls++;
      if (latePolls === 2) lateBothPolled.resolve();
      return res;
    };

    const inspectAStarted = createDeferred();
    const releaseInspectA = createDeferred();
    const slowInspectIo = wrapIo(setupLate.ctx.local, {
      async onExec(argv, _opts, orig) {
        if (argv[0] === "node" && argv[1] === "-e" && argv[4] === wtLateA) {
          inspectAStarted.resolve();
          await releaseInspectA.promise;
        }
        return orig();
      },
    });
    const runLate = makeContext({
      cwd: repo,
      rootDir: root,
      driver: driverLate,
      clock: vClockLate,
      ioFor: async () => slowInspectIo,
    });
    const waitLate = main(["wait", "--any", "--timeout", "4", "wt-late-a", "wt-late-b"], runLate.ctx);
    await lateBothPolled.promise;
    await flushMicrotasks();

    gitWorktreeRemove(repo, wtLateA);
    driverLate.exitProgram(sLateA);
    await inspectAStarted.promise;

    driverLate.setStatus(sLateB, { state: "done", now: vClockLate.nowDate().toISOString() });
    expect(await waitLate).toBe(0);
    const stderrAtReturn = runLate.getStderr();
    expect(stderrAtReturn).toBe("wt-late-b: done (0s)\n");

    releaseInspectA.resolve();
    await flushMicrotasks();
    expect(runLate.getStderr()).toBe(stderrAtReturn);
  });

  test("adoptLane retries transient driverFor errors and bounds slow driverFor by --timeout", async () => {
    const root = await makeTempDir();
    const repo = await createGitRepo(root);
    const vClock1 = createVirtualClock(T0_MS);

    const rexDriver = createTestDriver({ id: "rex", now: vClock1.nowDate });
    const tmuxDriver = createTestDriver({ id: "tmux", now: vClock1.nowDate });
    const setup = makeContext({ cwd: repo, rootDir: root, driver: rexDriver, clock: vClock1 });

    const wtRetry = addGitWorktree(repo, "wt-adopt-retry");
    const sTmux = await openSession(tmuxDriver, wtRetry);
    tmuxDriver.setStatus(sTmux, { state: "done", now: vClock1.nowDate().toISOString() });
    await writeLane(setup.ctx.local, makeLane({ handle: "wt-adopt-retry", worktree: wtRetry, branch: "wt-adopt-retry", session: null }));

    const lookup0Done = createDeferred();
    const fenceAdoptedDone = createDeferred();
    const retryIo = wrapIo(setup.ctx.local, {
      async onRead(hostPath, orig) {
        const res = await orig();
        if (hostPath.endsWith("/lane.json")) lookup0Done.resolve();
        if (hostPath.endsWith("/sent.json")) fenceAdoptedDone.resolve();
        return res;
      },
    });
    let tmuxCalls = 0;
    const tmuxFirstFailed = createDeferred();
    const runRetry = makeContext({
      cwd: repo,
      rootDir: root,
      driver: rexDriver,
      clock: vClock1,
      ioFor: async () => retryIo,
      driverFor: async (mux) => {
        if (mux === "tmux") {
          tmuxCalls++;
          if (tmuxCalls === 1) {
            tmuxFirstFailed.resolve();
            throw new Error("endpoint temporarily offline");
          }
          return tmuxDriver;
        }
        return rexDriver;
      },
    });
    const waitRetry = main(["wait", "--timeout", "10", "wt-adopt-retry"], runRetry.ctx);
    await lookup0Done.promise;
    await flushMicrotasks();

    await writeLane(
      setup.ctx.local,
      { ...makeLane({ handle: "wt-adopt-retry", worktree: wtRetry, branch: "wt-adopt-retry", session: sTmux }), mux: "tmux" },
    );
    await vClock1.advanceBy(2000);
    await tmuxFirstFailed.promise;
    await flushMicrotasks();

    await vClock1.advanceBy(2000);
    await fenceAdoptedDone.promise;
    await flushMicrotasks();

    await vClock1.advanceBy(2000);
    expect(await waitRetry).toBe(0);
    expect(tmuxCalls).toBe(2);
    expect(runRetry.getStderr()).toContain("wt-adopt-retry: done");

    const vClock2 = createVirtualClock(T0_MS);
    const wtSlowAdopt = addGitWorktree(repo, "wt-adopt-slow");
    await writeLane(setup.ctx.local, makeLane({ handle: "wt-adopt-slow", worktree: wtSlowAdopt, branch: "wt-adopt-slow", session: null }));

    const slowAdoptLookup0 = createDeferred();
    const slowAdoptStarted = createDeferred();
    const slowAdoptNever = createDeferred();
    const slowAdoptIo = wrapIo(setup.ctx.local, {
      async onRead(hostPath, orig) {
        const res = await orig();
        if (hostPath.endsWith("/lane.json")) slowAdoptLookup0.resolve();
        return res;
      },
    });
    const runSlowAdopt = makeContext({
      cwd: repo,
      rootDir: root,
      driver: rexDriver,
      clock: vClock2,
      ioFor: async () => slowAdoptIo,
      driverFor: async (mux) => {
        if (mux === "tmux") {
          slowAdoptStarted.resolve();
          await slowAdoptNever.promise;
          return tmuxDriver;
        }
        return rexDriver;
      },
    });
    const waitSlowAdopt = main(["wait", "--timeout", "3", "wt-adopt-slow"], runSlowAdopt.ctx);
    await slowAdoptLookup0.promise;
    await flushMicrotasks();

    await writeLane(
      setup.ctx.local,
      { ...makeLane({ handle: "wt-adopt-slow", worktree: wtSlowAdopt, branch: "wt-adopt-slow", session: sTmux }), mux: "tmux" },
    );
    await vClock2.advanceBy(2000);
    await slowAdoptStarted.promise;
    await flushMicrotasks();

    await vClock2.advanceBy(1000);
    expect(await waitSlowAdopt).toBe(1);
    expect(runSlowAdopt.getStderr()).toBe("Timeout waiting for: wt-adopt-slow\n");
  });

  test("Round 3 command-level regressions: --any concurrent merge, immediate seenAgent, hung sibling failure precedence, and slow setup driverFor", async () => {
    const root = await makeTempDir();
    const repo = await createGitRepo(root);

    const vClock1 = createVirtualClock(T0_MS);
    const driver1 = createTestDriver({ now: vClock1.nowDate, statusMany: true });
    const setup1 = makeContext({ cwd: repo, rootDir: root, driver: driver1, clock: vClock1 });
    const wtA1 = addGitWorktree(repo, "r3-a1");
    const wtB1 = addGitWorktree(repo, "r3-b1");
    const sA1 = await openSession(driver1, wtA1);
    const sB1 = await openSession(driver1, wtB1);
    driver1.setStatus(sA1, { state: "working", now: vClock1.nowDate().toISOString() });
    driver1.setStatus(sB1, { state: "working", now: vClock1.nowDate().toISOString() });
    await writeLane(setup1.ctx.local, makeLane({ handle: "r3-a1", worktree: wtA1, branch: "r3-a1", session: sA1 }));
    await writeLane(setup1.ctx.local, makeLane({ handle: "r3-b1", worktree: wtB1, branch: "r3-b1", session: sB1 }));

    const poll0R31 = createDeferred();
    const origBatchR31 = driver1.statusMany.bind(driver1);
    driver1.statusMany = async (sessions) => {
      const res = await origBatchR31(sessions);
      poll0R31.resolve();
      return res;
    };
    const inspectA1Done = createDeferred();
    const inspectB1Started = createDeferred();
    const releaseInspectB1 = createDeferred();
    const ioR31 = wrapIo(setup1.ctx.local, {
      async onExec(argv, _opts, orig) {
        if (argv[0] === "node" && argv[1] === "-e" && argv[4] === wtB1) {
          inspectB1Started.resolve();
          await releaseInspectB1.promise;
        }
        const res = await orig();
        if (argv[0] === "node" && argv[1] === "-e" && argv[4] === wtA1) {
          inspectA1Done.resolve();
        }
        return res;
      },
    });
    const runR31 = makeContext({ cwd: repo, rootDir: root, driver: driver1, clock: vClock1, ioFor: async () => ioR31 });
    const waitR31 = main(["wait", "--any", "--timeout", "5", "r3-a1", "r3-b1"], runR31.ctx);
    await poll0R31.promise;
    await flushMicrotasks();

    gitWorktreeRemove(repo, wtB1);
    driver1.exitProgram(sB1);
    await inspectB1Started.promise;
    driver1.exitProgram(sA1);
    await inspectA1Done.promise;
    await flushMicrotasks();

    releaseInspectB1.resolve();
    expect(await waitR31).toBe(0);
    expect(runR31.getStderr()).toBe("r3-b1: merged (0s)\n");

    const vClock2 = createVirtualClock(T0_MS);
    const driver2 = createTestDriver({ now: vClock2.nowDate, statusMany: false });
    const wtA2 = addGitWorktree(repo, "r3-a2");
    const wtB2 = addGitWorktree(repo, "r3-b2");
    const sA2 = await openSession(driver2, wtA2);
    const sB2 = await openSession(driver2, wtB2);
    driver2.setStatus(sA2, { state: "working", now: vClock2.nowDate().toISOString() });
    driver2.setStatus(sB2, { state: "working", now: vClock2.nowDate().toISOString() });
    await writeLane(setup1.ctx.local, makeLane({ handle: "r3-a2", worktree: wtA2, branch: "r3-a2", session: sA2 }));
    await writeLane(setup1.ctx.local, makeLane({ handle: "r3-b2", worktree: wtB2, branch: "r3-b2", session: sB2 }));

    const pollA2Done = createDeferred();
    const pollB2Never = createDeferred();
    const origStatus2 = driver2.status.bind(driver2);
    driver2.status = async (session) => {
      if (session === sB2) {
        await pollB2Never.promise;
      }
      const res = await origStatus2(session);
      if (session === sA2) pollA2Done.resolve();
      return res;
    };
    const runR32 = makeContext({ cwd: repo, rootDir: root, driver: driver2, clock: vClock2 });
    const waitR32 = main(["wait", "--timeout", "2", "r3-a2", "r3-b2"], runR32.ctx);
    await pollA2Done.promise;
    await flushMicrotasks();

    driver2.exitProgram(sA2);
    expect(await waitR32).toBe(3);
    expect(runR32.getStderr()).toBe("r3-a2: agent exited unexpectedly\n");

    const vClock3 = createVirtualClock(T0_MS);
    const driver3 = createTestDriver({ now: vClock3.nowDate, statusMany: false });
    const wtA3 = addGitWorktree(repo, "r3-a3");
    const wtB3 = addGitWorktree(repo, "r3-b3");
    const sA3 = await openSession(driver3, wtA3);
    const sB3 = await openSession(driver3, wtB3);
    driver3.setStatus(sA3, { state: "working", now: vClock3.nowDate().toISOString() });
    driver3.setStatus(sB3, { state: "working", now: vClock3.nowDate().toISOString() });
    await writeLane(
      setup1.ctx.local,
      makeLane({
        handle: "r3-a3",
        worktree: wtA3,
        branch: "r3-a3",
        session: sA3,
        launch: { at: new Date(T0_MS - 35_000).toISOString(), prompted: true },
      }),
    );
    await writeLane(setup1.ctx.local, makeLane({ handle: "r3-b3", worktree: wtB3, branch: "r3-b3", session: sB3 }));

    const pollA3Done = createDeferred();
    const pollB3Never = createDeferred();
    const origStatus3 = driver3.status.bind(driver3);
    driver3.status = async (session) => {
      if (session === sB3) await pollB3Never.promise;
      const res = await origStatus3(session);
      if (session === sA3) pollA3Done.resolve();
      return res;
    };
    const fenceA3Done = createDeferred();
    const ioR33 = wrapIo(setup1.ctx.local, {
      async onRead(hostPath, orig) {
        const res = await orig();
        if (hostPath.includes("r3-a3") && hostPath.endsWith("/sent.json")) {
          fenceA3Done.resolve();
        }
        return res;
      },
    });
    const runR33 = makeContext({ cwd: repo, rootDir: root, driver: driver3, clock: vClock3, ioFor: async () => ioR33 });
    const waitR33 = main(["wait", "--any", "--timeout", "1", "r3-a3", "r3-b3"], runR33.ctx);
    await Promise.all([pollA3Done.promise, fenceA3Done.promise]);
    await flushMicrotasks();

    driver3.setStatus(sA3, { state: "idle", changedAt: null, activeAt: null, now: vClock3.nowDate().toISOString() });
    await flushMicrotasks();
    await vClock3.advanceBy(1000);
    expect(await waitR33).toBe(4);
    expect(runR33.getStderr()).toContain("r3-a3: stalled:");

    const vClock4 = createVirtualClock(T0_MS);
    const driver4 = createTestDriver({ now: vClock4.nowDate });
    const wtSetup = addGitWorktree(repo, "r3-slow-setup");
    const sSetup = await openSession(driver4, wtSetup);
    await writeLane(setup1.ctx.local, makeLane({ handle: "r3-slow-setup", worktree: wtSetup, branch: "r3-slow-setup", session: sSetup }));

    const driverForStarted = createDeferred();
    const driverForNever = createDeferred();
    const runR34 = makeContext({
      cwd: repo,
      rootDir: root,
      driver: driver4,
      clock: vClock4,
      driverFor: async () => {
        driverForStarted.resolve();
        await driverForNever.promise;
        return driver4;
      },
    });
    const waitR34 = main(["wait", "--timeout", "1", "r3-slow-setup"], runR34.ctx);
    await driverForStarted.promise;
    await flushMicrotasks();

    await vClock4.advanceBy(1000);
    expect(await waitR34).toBe(1);
    expect(runR34.getStderr()).toBe("Timeout waiting for: r3-slow-setup\n");
  });

  test("interrogate runtime-shell regressions: bounded remote findLane, sync watch subscribe, malformed statusMany, and synchronous timer cleanup", async () => {
    const root = await makeTempDir();
    const repo = await createGitRepo(root);

    const root1 = await makeTempDir();
    const repo1 = await createGitRepo(root1);
    const vClock1 = createVirtualClock(T0_MS);
    const driver1 = createTestDriver({ now: vClock1.nowDate });
    const ioForStarted = createDeferred();
    const ioForNever = createDeferred();
    const runRS1 = makeContext({
      cwd: repo1,
      rootDir: root1,
      driver: driver1,
      clock: vClock1,
      ioFor: async (host) => {
        if (host === "remote-box") {
          ioForStarted.resolve();
          await ioForNever.promise;
        }
        return runRS1.ctx.local;
      },
    });
    await writePointer(runRS1.ctx, {
      handle: "rwt-hang",
      project: "repo",
      host: "remote-box",
      mux: "rex",
      worktree: "/remote/wt/rwt-hang",
    });
    const waitRS1 = main(["wait", "--timeout", "1", "rwt-hang"], runRS1.ctx);
    await ioForStarted.promise;
    await flushMicrotasks();
    await vClock1.advanceBy(1000);
    expect(await waitRS1).toBe(1);
    expect(runRS1.getStderr()).toBe("Timeout waiting for: rwt-hang\n");

    const vClock2 = createVirtualClock(T0_MS);
    const wtSync = addGitWorktree(repo, "rs-sync-watch");
    const syncDriver = {
      id: "rex",
      watch(_session, onChange, signal) {
        const iso = vClock2.nowDate().toISOString();
        onChange({ state: "working", changedAt: iso, activeAt: iso, now: iso });
        return new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      },
      async status() {
        const iso = vClock2.nowDate().toISOString();
        return { state: "done", changedAt: iso, activeAt: iso, now: iso };
      },
    };
    const runRS2 = makeContext({ cwd: repo, rootDir: root, driver: syncDriver, clock: vClock2 });
    await writeLane(runRS2.ctx.local, makeLane({ handle: "rs-sync-watch", worktree: wtSync, branch: "rs-sync-watch", session: "s-sync" }));
    expect(await main(["wait", "--timeout", "0", "rs-sync-watch"], runRS2.ctx)).toBe(0);
    expect(runRS2.getStderr()).toBe("rs-sync-watch: done (0s)\n");

    const wtLeak = addGitWorktree(repo, "rs-sync-timer");
    const leakDriver = createTestDriver({ now: () => new Date(T0_MS), statusMany: false });
    const sLeak = await openSession(leakDriver, wtLeak);
    leakDriver.setStatus(sLeak, { state: "done" });
    let activeSyncTimers = 0;
    let firstTimerFiredSync = false;
    let monoLeak = 0;
    const syncClock = {
      nowMs: () => monoLeak,
      wallNowMs: () => T0_MS + monoLeak,
      nowDate: () => new Date(T0_MS + monoLeak),
      setTimer(_delay, fn) {
        activeSyncTimers++;
        let active = true;
        const cancel = () => {
          if (active) {
            active = false;
            activeSyncTimers--;
          }
        };
        if (!firstTimerFiredSync) {
          firstTimerFiredSync = true;
          monoLeak += 2000;
          active = false;
          activeSyncTimers--;
          fn();
        }
        return cancel;
      },
    };
    const runRS3 = makeContext({ cwd: repo, rootDir: root, driver: leakDriver, clock: syncClock });
    await writeLane(runRS3.ctx.local, makeLane({ handle: "rs-sync-timer", worktree: wtLeak, branch: "rs-sync-timer", session: sLeak }));
    expect(await main(["wait", "rs-sync-timer"], runRS3.ctx)).toBe(0);
    expect(activeSyncTimers).toBe(0);

    const wtBadBatch = addGitWorktree(repo, "rs-bad-batch");
    const vClock4 = createVirtualClock(T0_MS);
    let round4 = 0;
    const r4Barriers = [createDeferred(), createDeferred(), createDeferred()];
    const badBatchDriver = {
      id: "rex",
      watch: (_s, _cb, signal) => new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true })),
      async statusMany(sessions) {
        round4++;
        const iso = vClock4.nowDate().toISOString();
        if (round4 === 1) {
          r4Barriers[0].resolve();
          return new Map([[sessions[0], { state: "working", changedAt: iso, activeAt: iso, now: iso }]]);
        }
        if (round4 === 2) {
          r4Barriers[1].resolve();
          return new Set();
        }
        if (round4 === 3) {
          r4Barriers[2].resolve();
          const obj = {};
          Object.defineProperty(obj, sessions[0], {
            enumerable: true,
            get() {
              throw new Error("getter-boom");
            },
          });
          return obj;
        }
        return new Map([[sessions[0], { state: "done", changedAt: iso, activeAt: iso, now: iso }]]);
      },
    };
    const unhandled = [];
    const onUnhandled = (err) => unhandled.push(err);
    process.on("unhandledRejection", onUnhandled);
    try {
      const runRS4 = makeContext({ cwd: repo, rootDir: root, driver: badBatchDriver, clock: vClock4 });
      await writeLane(runRS4.ctx.local, makeLane({ handle: "rs-bad-batch", worktree: wtBadBatch, branch: "rs-bad-batch", session: "s-bad" }));
      const waitRS4 = main(["wait", "--timeout", "10", "rs-bad-batch"], runRS4.ctx);
      await r4Barriers[0].promise;
      await flushMicrotasks();
      await vClock4.advanceBy(2000);
      await r4Barriers[1].promise;
      await flushMicrotasks();
      await vClock4.advanceBy(2000);
      await r4Barriers[2].promise;
      await flushMicrotasks();
      await vClock4.advanceBy(2000);
      expect(await waitRS4).toBe(0);
      expect(round4).toBe(4);
      expect(unhandled).toEqual([]);
      expect(runRS4.getStderr()).toBe("rs-bad-batch: done (6s)\n");
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("PR #227 Round 1 regressions: host-partitioned statusMany + fallback, pendingObs queue, watch retry, slow lookup across null, and real tmux watch/poll race", async () => {
    const root1 = await makeTempDir();
    const repo1 = await createGitRepo(root1);
    const root = await makeTempDir();
    const repo = await createGitRepo(root);

    const vClock1 = createVirtualClock(T0_MS);
    const driver1 = createTestDriver({ now: vClock1.nowDate, statusMany: true });
    const wtLocal = addGitWorktree(repo1, "r1-local-ok");
    const wtRemote = addGitWorktree(repo1, "r1-remote-down");
    const sLocal = await openSession(driver1, wtLocal);
    const sRemote = await openSession(driver1, wtRemote);
    driver1.setStatus(sLocal, { state: "done", now: vClock1.nowDate().toISOString() });
    driver1.setStatus(sRemote, { state: "working", now: vClock1.nowDate().toISOString() });

    const run1 = makeContext({
      cwd: repo1,
      rootDir: root1,
      driver: driver1,
      clock: vClock1,
      ioFor: async () => run1.ctx.local,
    });
    await writeLane(run1.ctx.local, makeLane({ handle: "r1-local-ok", worktree: wtLocal, branch: "r1-local-ok", session: sLocal }));
    const remoteLane = makeLane({
      handle: "r1-remote-down",
      host: "remote-down",
      worktree: wtRemote,
      branch: "r1-remote-down",
      session: sRemote,
    });
    await writeLane(run1.ctx.local, remoteLane);
    await writePointer(run1.ctx, remoteLane);

    const origBatch1 = driver1.statusMany.bind(driver1);
    /** @type {string[][]} */
    const seenBatches = [];
    driver1.statusMany = async (sessions) => {
      seenBatches.push([...sessions]);
      if (sessions.includes(sRemote)) {
        throw new LaneError("error", 'host "remote-down" is unreachable');
      }
      return origBatch1(sessions);
    };
    const origStatus1 = driver1.status.bind(driver1);
    driver1.status = async (session) => {
      if (session === sRemote) {
        throw new LaneError("error", 'host "remote-down" is unreachable');
      }
      return origStatus1(session);
    };
    expect(await main(["wait", "--any", "--timeout", "1", "r1-local-ok", "r1-remote-down"], run1.ctx)).toBe(0);
    expect(run1.getStderr()).toBe("r1-local-ok: done (0s)\n");
    expect(seenBatches.some((b) => b.includes(sLocal) && b.includes(sRemote))).toBe(false);

    const vClock1b = createVirtualClock(T0_MS);
    const driver1b = createTestDriver({ now: vClock1b.nowDate, statusMany: true });
    driver1b.watch = undefined;
    const wtFbA = addGitWorktree(repo, "r1-fb-a");
    const wtFbB = addGitWorktree(repo, "r1-fb-b");
    const sFbA = await openSession(driver1b, wtFbA);
    const sFbB = await openSession(driver1b, wtFbB);
    driver1b.setStatus(sFbA, { state: "done", now: vClock1b.nowDate().toISOString() });
    driver1b.setStatus(sFbB, { state: "working", now: vClock1b.nowDate().toISOString() });
    driver1b.statusMany = async () => {
      throw new LaneError("error", "batch endpoint temporarily failed");
    };
    const origStatus1b = driver1b.status.bind(driver1b);
    driver1b.status = async (session) => {
      if (session === sFbB) throw new LaneError("error", "single session error");
      return origStatus1b(session);
    };
    const run1b = makeContext({ cwd: repo, rootDir: root, driver: driver1b, clock: vClock1b });
    await writeLane(run1b.ctx.local, makeLane({ handle: "r1-fb-a", worktree: wtFbA, branch: "r1-fb-a", session: sFbA }));
    await writeLane(run1b.ctx.local, makeLane({ handle: "r1-fb-b", worktree: wtFbB, branch: "r1-fb-b", session: sFbB }));
    expect(await main(["wait", "--any", "--timeout", "1", "r1-fb-a", "r1-fb-b"], run1b.ctx)).toBe(0);
    expect(run1b.getStderr()).toBe("r1-fb-a: done (0s)\n");

    const vClock4 = createVirtualClock(T0_MS);
    const driver4 = createTestDriver({ now: vClock4.nowDate, statusMany: false });
    const wtQueue = addGitWorktree(repo, "r1-fence-queue");
    const sQueue = await openSession(driver4, wtQueue);
    driver4.setStatus(sQueue, { state: "working", now: vClock4.nowDate().toISOString() });
    const fenceReadStarted = createDeferred();
    const releaseFenceRead = createDeferred();
    const run4Base = makeContext({ cwd: repo, rootDir: root, driver: driver4, clock: vClock4 });
    await writeLane(run4Base.ctx.local, makeLane({ handle: "r1-fence-queue", worktree: wtQueue, branch: "r1-fence-queue", session: sQueue }));
    const slowFenceIo = wrapIo(run4Base.ctx.local, {
      async onRead(hostPath, orig) {
        if (hostPath.includes("r1-fence-queue") && hostPath.endsWith("/sent.json")) {
          fenceReadStarted.resolve();
          await releaseFenceRead.promise;
        }
        return orig();
      },
    });
    const run4 = makeContext({ cwd: repo, rootDir: root, driver: driver4, clock: vClock4, ioFor: async () => slowFenceIo });
    const wait4 = main(["wait", "--timeout", "2", "r1-fence-queue"], run4.ctx);
    await fenceReadStarted.promise;
    await flushMicrotasks();
    driver4.setStatus(sQueue, { state: "done", now: new Date(T0_MS + 20).toISOString() });
    driver4.setStatus(sQueue, { state: "working", now: new Date(T0_MS + 50).toISOString() });
    await flushMicrotasks();
    releaseFenceRead.resolve();
    expect(await wait4).toBe(0);
    expect(run4.getStderr()).toBe("r1-fence-queue: done (0s)\n");

    const vClock5 = createVirtualClock(T0_MS);
    const wtWatchRetry = addGitWorktree(repo, "r1-watch-retry");
    let watchAttempts = 0;
    const firstWatchFailed = createDeferred();
    const secondWatchSubscribed = createDeferred();
    /** @type {((obs: any) => void) | null} */
    let secondWatchCb = null;
    const flakyWatchDriver = {
      id: "rex",
      async status() {
        const iso = vClock5.nowDate().toISOString();
        return { state: "working", changedAt: iso, activeAt: iso, now: iso };
      },
      watch(_session, onChange, signal) {
        watchAttempts++;
        if (watchAttempts === 1) {
          firstWatchFailed.resolve();
          return Promise.reject(new Error("transient watch subscribe failure"));
        }
        secondWatchCb = onChange;
        secondWatchSubscribed.resolve();
        return new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      },
    };
    const run5 = makeContext({ cwd: repo, rootDir: root, driver: flakyWatchDriver, clock: vClock5 });
    await writeLane(run5.ctx.local, makeLane({ handle: "r1-watch-retry", worktree: wtWatchRetry, branch: "r1-watch-retry", session: "s-wr" }));
    const wait5 = main(["wait", "--timeout", "3", "r1-watch-retry"], run5.ctx);
    await firstWatchFailed.promise;
    await flushMicrotasks(16);
    await vClock5.advanceBy(2000);
    await secondWatchSubscribed.promise;
    await flushMicrotasks();
    const doneIso = new Date(T0_MS + 2100).toISOString();
    secondWatchCb?.({ state: "done", changedAt: doneIso, activeAt: doneIso, now: doneIso });
    expect(await wait5).toBe(0);
    expect(watchAttempts).toBe(2);
    expect(run5.getStderr()).toBe("r1-watch-retry: done (2s)\n");

    const vClock6 = createVirtualClock(T0_MS);
    const wtTmux = addGitWorktree(repo, "r1-tmux-race");
    const tmuxSession = "tmux:pane:%1:%1:100-200";
    let displayCalls = 0;
    const watchInitialStarted = createDeferred();
    const releaseWatchInitial = createDeferred();
    const poll0SawAgent = createDeferred();
    const confirmDisplayDone = createDeferred();
    const tmuxDriver = createTmuxDriver({
      now: vClock6.nowDate,
      pollIntervalMs: 60_000,
      async run(argv) {
        if (argv[0] === "ps") {
          return { code: 0, stdout: "", stderr: "" };
        }
        if (argv.includes("display-message")) {
          displayCalls++;
          if (displayCalls === 1) {
            watchInitialStarted.resolve();
            await releaseWatchInitial.promise;
            return { code: 0, stdout: "100-200\t%1\t0\t999999\tbash\tbash\t1700000000\tshell\n", stderr: "" };
          }
          if (displayCalls === 2) {
            poll0SawAgent.resolve();
            return { code: 0, stdout: "100-200\t%1\t0\t999999\tclaude\tbash\t1700000000\tClaude\n", stderr: "" };
          }
          confirmDisplayDone.resolve();
          return { code: 0, stdout: "100-200\t%1\t0\t999999\tclaude\tbash\t1700000000\tClaude\n", stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    const run6 = makeContext({ cwd: repo, rootDir: root, driver: tmuxDriver, clock: vClock6 });
    await writeLane(
      run6.ctx.local,
      { ...makeLane({ handle: "r1-tmux-race", worktree: wtTmux, branch: "r1-tmux-race", session: tmuxSession }), mux: "tmux" },
    );
    const wait6 = main(["wait", "--timeout", "1", "r1-tmux-race"], run6.ctx);
    await Promise.all([watchInitialStarted.promise, poll0SawAgent.promise]);
    await flushMicrotasks();
    releaseWatchInitial.resolve();
    await confirmDisplayDone.promise;
    await flushMicrotasks();
    await vClock6.advanceBy(1000);
    expect(await wait6).toBe(1);
    expect(run6.getStderr()).toBe("Timeout waiting for: r1-tmux-race\n");

    const vClockLookup = createVirtualClock(T0_MS);
    const driverLookup = createTestDriver({ now: vClockLookup.nowDate, statusMany: false });
    driverLookup.watch = undefined;
    const wtSlowLookup = addGitWorktree(repo, "r1-slow-lookup");
    const sSlowLookup = await openSession(driverLookup, wtSlowLookup, { atShell: true });
    const runLookupBase = makeContext({ cwd: repo, rootDir: root, driver: driverLookup, clock: vClockLookup });
    await writeLane(
      runLookupBase.ctx.local,
      makeLane({ handle: "r1-slow-lookup", worktree: wtSlowLookup, branch: "r1-slow-lookup", session: sSlowLookup }),
    );
    const lookupStarted = createDeferred();
    const releaseLookup = createDeferred();
    let pollCountLookup = 0;
    const secondNullPolled = createDeferred();
    const origStatusLookup = driverLookup.status.bind(driverLookup);
    driverLookup.status = async (session) => {
      pollCountLookup++;
      const res = await origStatusLookup(session);
      if (pollCountLookup === 2) secondNullPolled.resolve();
      return res;
    };
    const slowLookupIo = wrapIo(runLookupBase.ctx.local, {
      async onExec(argv, _opts, orig) {
        if (argv[0] === "git" && argv.includes("--git-dir") && argv.includes(wtSlowLookup)) {
          lookupStarted.resolve();
          await releaseLookup.promise;
        }
        return orig();
      },
    });
    const runLookup = makeContext({ cwd: repo, rootDir: root, driver: driverLookup, clock: vClockLookup, ioFor: async () => slowLookupIo });
    const waitLookup = main(["wait", "--timeout", "5", "r1-slow-lookup"], runLookup.ctx);
    await lookupStarted.promise;
    await flushMicrotasks();
    await vClockLookup.advanceBy(2000);
    await secondNullPolled.promise;
    await flushMicrotasks();
    gitWorktreeRemove(repo, wtSlowLookup);
    releaseLookup.resolve();
    expect(await waitLookup).toBe(0);
    expect(runLookup.getStderr()).toBe("r1-slow-lookup: merged (2s)\n");
  });

  test("PR #227 Round 2 regressions: fence retry on exited, non-matching buffer exit, fallback seq/reached/missing-key, live Rex watch preserved, and stale replacement tmux snapshot", async () => {
    const root = await makeTempDir();
    const repo = await createGitRepo(root);

    const vClock1a = createVirtualClock(T0_MS);
    const driver1a = createTestDriver({ now: vClock1a.nowDate, statusMany: false });
    const wt1a = addGitWorktree(repo, "r2-fence-retry");
    const s1a = await openSession(driver1a, wt1a);
    driver1a.setStatus(s1a, { state: "done", now: vClock1a.nowDate().toISOString() });
    const base1a = makeContext({ cwd: repo, rootDir: root, driver: driver1a, clock: vClock1a });
    await writeLane(base1a.ctx.local, makeLane({ handle: "r2-fence-retry", worktree: wt1a, branch: "r2-fence-retry", session: s1a }));
    let fenceReads1a = 0;
    const firstFenceStarted1a = createDeferred();
    const releaseFirstFenceFail1a = createDeferred();
    const io1a = wrapIo(base1a.ctx.local, {
      async onRead(hostPath, orig) {
        if (hostPath.includes("r2-fence-retry") && hostPath.endsWith("/sent.json")) {
          fenceReads1a++;
          if (fenceReads1a === 1) {
            firstFenceStarted1a.resolve();
            await releaseFirstFenceFail1a.promise;
            throw new LaneError("error", "transient readSent failure");
          }
        }
        return orig();
      },
    });
    const run1a = makeContext({ cwd: repo, rootDir: root, driver: driver1a, clock: vClock1a, ioFor: async () => io1a });
    const wait1a = main(["wait", "--timeout", "5", "r2-fence-retry"], run1a.ctx);
    await firstFenceStarted1a.promise;
    await flushMicrotasks();
    driver1a.exitProgram(s1a);
    await flushMicrotasks(16);
    releaseFirstFenceFail1a.resolve();
    await flushMicrotasks(16);
    await vClock1a.advanceBy(2000);
    expect(await wait1a).toBe(0);
    expect(fenceReads1a).toBe(2);
    expect(run1a.getStderr()).toBe("r2-fence-retry: done (0s)\n");

    const vClock1b = createVirtualClock(T0_MS);
    const driver1b = createTestDriver({ now: vClock1b.nowDate, statusMany: false });
    const wt1b = addGitWorktree(repo, "r2-nonmatch-exit");
    const s1b = await openSession(driver1b, wt1b);
    driver1b.setStatus(s1b, { state: "working", now: vClock1b.nowDate().toISOString() });
    const base1b = makeContext({ cwd: repo, rootDir: root, driver: driver1b, clock: vClock1b });
    await writeLane(base1b.ctx.local, makeLane({ handle: "r2-nonmatch-exit", worktree: wt1b, branch: "r2-nonmatch-exit", session: s1b }));
    const fenceHung1b = createDeferred();
    const fenceStarted1b = createDeferred();
    const io1b = wrapIo(base1b.ctx.local, {
      async onRead(hostPath, orig) {
        if (hostPath.includes("r2-nonmatch-exit") && hostPath.endsWith("/sent.json")) {
          fenceStarted1b.resolve();
          await fenceHung1b.promise;
        }
        return orig();
      },
    });
    const run1b = makeContext({ cwd: repo, rootDir: root, driver: driver1b, clock: vClock1b, ioFor: async () => io1b });
    const wait1b = main(["wait", "r2-nonmatch-exit"], run1b.ctx);
    await fenceStarted1b.promise;
    await flushMicrotasks();
    driver1b.exitProgram(s1b);
    expect(await wait1b).toBe(3);
    expect(run1b.getStderr()).toBe("r2-nonmatch-exit: agent exited unexpectedly\n");

    const vClock2a = createVirtualClock(T0_MS);
    const driver2a = createTestDriver({ now: vClock2a.nowDate, statusMany: true });
    const wt2aA = addGitWorktree(repo, "r2-fb-seq-a");
    const wt2aB = addGitWorktree(repo, "r2-fb-seq-b");
    const s2aA = await openSession(driver2a, wt2aA);
    const s2aB = await openSession(driver2a, wt2aB);
    driver2a.setStatus(s2aA, { state: "working", now: vClock2a.nowDate().toISOString() });
    driver2a.setStatus(s2aB, { state: "working", now: vClock2a.nowDate().toISOString() });
    const batch2aStarted = createDeferred();
    const rejectBatch2a = createDeferred();
    driver2a.statusMany = async () => {
      batch2aStarted.resolve();
      await rejectBatch2a.promise;
      throw new LaneError("error", "batch rejected");
    };
    /** @type {string[]} */
    const fallbackQueriedSessions = [];
    const origStatus2a = driver2a.status.bind(driver2a);
    driver2a.status = async (session) => {
      fallbackQueriedSessions.push(session);
      return origStatus2a(session);
    };
    const run2a = makeContext({ cwd: repo, rootDir: root, driver: driver2a, clock: vClock2a });
    const laneAReached = createDeferred();
    const origWrite2a = run2a.ctx.stderr.write.bind(run2a.ctx.stderr);
    run2a.ctx.stderr.write = (chunk) => {
      if (String(chunk).includes("r2-fb-seq-a: done")) {
        laneAReached.resolve();
      }
      return origWrite2a(chunk);
    };
    await writeLane(run2a.ctx.local, makeLane({ handle: "r2-fb-seq-a", worktree: wt2aA, branch: "r2-fb-seq-a", session: s2aA }));
    await writeLane(run2a.ctx.local, makeLane({ handle: "r2-fb-seq-b", worktree: wt2aB, branch: "r2-fb-seq-b", session: s2aB }));
    const wait2a = main(["wait", "--timeout", "1", "r2-fb-seq-a", "r2-fb-seq-b"], run2a.ctx);
    await batch2aStarted.promise;
    await flushMicrotasks();
    driver2a.setStatus(s2aA, { state: "done", now: new Date(T0_MS + 10).toISOString() });
    driver2a.setStatus(s2aB, { state: "working", now: new Date(T0_MS + 20).toISOString() });
    await laneAReached.promise;
    await flushMicrotasks();
    driver2a.status = async (session) => {
      fallbackQueriedSessions.push(session);
      const iso = new Date(T0_MS + 30).toISOString();
      return { state: "done", changedAt: iso, activeAt: iso, now: iso };
    };
    rejectBatch2a.resolve();
    expect(await wait2a).toBe(0);
    expect(fallbackQueriedSessions).toEqual([s2aB]);
    expect(run2a.getStderr()).toContain("r2-fb-seq-a: done");
    expect(run2a.getStderr()).toContain("r2-fb-seq-b: done");

    const vClock2c = createVirtualClock(T0_MS);
    const driver2c = createTestDriver({ now: vClock2c.nowDate, statusMany: true });
    driver2c.watch = undefined;
    const wt2c = addGitWorktree(repo, "r2-missing-key");
    const s2c = await openSession(driver2c, wt2c);
    driver2c.setStatus(s2c, { state: "working", now: vClock2c.nowDate().toISOString() });
    let batch2cCount = 0;
    const r2cRound1 = createDeferred();
    const origBatch2c = driver2c.statusMany.bind(driver2c);
    driver2c.statusMany = async (sessions) => {
      batch2cCount++;
      if (batch2cCount === 1) {
        const res = await origBatch2c(sessions);
        r2cRound1.resolve();
        return res;
      }
      return new Map();
    };
    const run2c = makeContext({ cwd: repo, rootDir: root, driver: driver2c, clock: vClock2c });
    await writeLane(run2c.ctx.local, makeLane({ handle: "r2-missing-key", worktree: wt2c, branch: "r2-missing-key", session: s2c }));
    const wait2c = main(["wait", "--timeout", "5", "r2-missing-key"], run2c.ctx);
    await r2cRound1.promise;
    await flushMicrotasks();
    driver2c.setStatus(s2c, { state: "done", now: new Date(T0_MS + 2000).toISOString() });
    await vClock2c.advanceBy(2000);
    expect(await wait2c).toBe(0);
    expect(run2c.getStderr()).toBe("r2-missing-key: done (2s)\n");

    const vClock3a = createVirtualClock(T0_MS);
    const wt3a = addGitWorktree(repo, "r2-live-rex-watch");
    let rexWatchStarts = 0;
    const rexPollStarted = createDeferred();
    const releaseRexPoll = createDeferred();
    const releaseRexWatchDone = createDeferred();
    const rexWatchDriver = {
      id: "rex",
      async status() {
        rexPollStarted.resolve();
        await releaseRexPoll.promise;
        const iso = vClock3a.nowDate().toISOString();
        return { state: "working", changedAt: iso, activeAt: iso, now: iso };
      },
      async watch(_session, onChange, signal) {
        rexWatchStarts++;
        await releaseRexWatchDone.promise;
        if (signal.aborted) return;
        const iso = new Date(T0_MS + 50).toISOString();
        onChange({ state: "done", changedAt: iso, activeAt: iso, now: iso });
        await new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      },
    };
    const run3a = makeContext({ cwd: repo, rootDir: root, driver: rexWatchDriver, clock: vClock3a });
    await writeLane(run3a.ctx.local, makeLane({ handle: "r2-live-rex-watch", worktree: wt3a, branch: "r2-live-rex-watch", session: "s-rex" }));
    const wait3a = main(["wait", "--timeout", "1", "r2-live-rex-watch"], run3a.ctx);
    await rexPollStarted.promise;
    releaseRexPoll.resolve();
    await flushMicrotasks(16);
    releaseRexWatchDone.resolve();
    expect(await wait3a).toBe(0);
    expect(rexWatchStarts).toBe(1);
    expect(run3a.getStderr()).toBe("r2-live-rex-watch: done (0s)\n");

    const vClock3b = createVirtualClock(T0_MS);
    const wt3b = addGitWorktree(repo, "r2-tmux-stale-repl");
    const tmuxSession3b = "tmux:pane:%2:%2:100-200";
    let displayCalls3b = 0;
    const watchInitStarted3b = createDeferred();
    const releaseWatchInit3b = createDeferred();
    const tmuxDriver3b = createTmuxDriver({
      now: vClock3b.nowDate,
      pollIntervalMs: 60_000,
      async run(argv) {
        if (argv[0] === "ps") return { code: 0, stdout: "", stderr: "" };
        if (argv.includes("display-message")) {
          displayCalls3b++;
          if (displayCalls3b === 1) {
            watchInitStarted3b.resolve();
            await releaseWatchInit3b.promise;
            return { code: 0, stdout: "100-200\t%2\t0\t999999\tbash\tbash\t1700000000\tshell\n", stderr: "" };
          }
          if (displayCalls3b === 2) {
            return { code: 0, stdout: "100-200\t%2\t0\t999999\tbash\tbash\t1700000000\tshell\n", stderr: "" };
          }
          return { code: 0, stdout: "100-200\t%2\t0\t999999\tclaude\tbash\t1700000000\tClaude\n", stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    let statusCalls3b = 0;
    const poll0Done3b = createDeferred();
    const poll1Done3b = createDeferred();
    const confirmDone3b = createDeferred();
    const origStatus3b = tmuxDriver3b.status.bind(tmuxDriver3b);
    tmuxDriver3b.status = async (session) => {
      const idx = ++statusCalls3b;
      const res = await origStatus3b(session);
      if (idx === 1) poll0Done3b.resolve();
      if (idx === 2) poll1Done3b.resolve();
      if (idx === 3) confirmDone3b.resolve();
      return res;
    };
    const run3b = makeContext({ cwd: repo, rootDir: root, driver: tmuxDriver3b, clock: vClock3b });
    await writeLane(
      run3b.ctx.local,
      { ...makeLane({ handle: "r2-tmux-stale-repl", worktree: wt3b, branch: "r2-tmux-stale-repl", session: tmuxSession3b }), mux: "tmux" },
    );
    const wait3b = main(["wait", "--timeout", "3", "r2-tmux-stale-repl"], run3b.ctx);
    await Promise.all([watchInitStarted3b.promise, poll0Done3b.promise]);
    await flushMicrotasks(16);
    await vClock3b.advanceBy(2000);
    await poll1Done3b.promise;
    await flushMicrotasks(16);
    releaseWatchInit3b.resolve();
    await confirmDone3b.promise;
    await flushMicrotasks(16);
    await vClock3b.advanceBy(1000);
    expect(await wait3b).toBe(1);
    expect(statusCalls3b).toBe(3);
    expect(run3b.getStderr()).toBe("Timeout waiting for: r2-tmux-stale-repl\n");

    const vClockPart = createVirtualClock(T0_MS + 35_000);
    const wtPartA = addGitWorktree(repo, "r2-part-a");
    const wtPartB = addGitWorktree(repo, "r2-part-b");
    const partIso = new Date(T0_MS + 35_000).toISOString();
    const partBatchStarted = createDeferred();
    const releasePartBatch = createDeferred();
    const partWatchB = createDeferred();
    /** @type {((obs: unknown) => void) | null} */
    let partCbB = null;
    /** @type {string[]} */
    const partFallbackCalls = [];
    const partDriver = {
      id: "rex",
      async statusMany() {
        partBatchStarted.resolve();
        await releasePartBatch.promise;
        return new Map([["s-part-a", { state: "idle", changedAt: null, activeAt: null, now: partIso }]]);
      },
      async status(session) {
        partFallbackCalls.push(session);
        return { state: "done", changedAt: partIso, activeAt: partIso, now: partIso };
      },
      async watch(session, onChange, signal) {
        if (session === "s-part-b") {
          partCbB = onChange;
          partWatchB.resolve();
        }
        await new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      },
    };
    const partBase = makeContext({ cwd: repo, rootDir: root, driver: partDriver, clock: vClockPart });
    let partFenceReads = 0;
    const partFencesDone = createDeferred();
    const partIo = wrapIo(partBase.ctx.local, {
      async onRead(hostPath, orig) {
        const res = await orig();
        if ((hostPath.includes("r2-part-a") || hostPath.includes("r2-part-b")) && hostPath.endsWith("/sent.json")) {
          partFenceReads++;
          if (partFenceReads === 2) partFencesDone.resolve();
        }
        return res;
      },
    });
    const runPart = makeContext({ cwd: repo, rootDir: root, driver: partDriver, clock: vClockPart, ioFor: async () => partIo });
    await writeLane(
      runPart.ctx.local,
      makeLane({
        handle: "r2-part-a",
        worktree: wtPartA,
        branch: "r2-part-a",
        session: "s-part-a",
        launch: { at: new Date(T0_MS).toISOString(), prompted: true },
      }),
    );
    await writeLane(
      runPart.ctx.local,
      makeLane({ handle: "r2-part-b", worktree: wtPartB, branch: "r2-part-b", session: "s-part-b" }),
    );
    const waitPart = main(["wait", "--any", "r2-part-a", "r2-part-b"], runPart.ctx);
    await Promise.all([partBatchStarted.promise, partWatchB.promise, partFencesDone.promise]);
    await flushMicrotasks(16);
    partCbB?.({ state: "working", changedAt: partIso, activeAt: partIso, now: partIso });
    releasePartBatch.resolve();
    expect(await waitPart).toBe(0);
    expect(partFallbackCalls).toEqual(["s-part-b"]);
    expect(runPart.getStderr()).toBe("r2-part-b: done (0s)\n");

    const vClockFifo = createVirtualClock(T0_MS);
    const wtFifo = addGitWorktree(repo, "r2-tmux-fifo");
    const tmuxSessionFifo = "tmux:pane:%3:%3:100-200";
    let displayCallsFifo = 0;
    const fifoWatch1Started = createDeferred();
    const fifoPoll0Started = createDeferred();
    const releaseFifoWatch1 = createDeferred();
    const releaseFifoPoll0 = createDeferred();
    const tmuxDriverFifo = createTmuxDriver({
      now: vClockFifo.nowDate,
      pollIntervalMs: 60_000,
      async run(argv) {
        if (argv[0] === "ps") return { code: 0, stdout: "", stderr: "" };
        if (argv.includes("display-message")) {
          displayCallsFifo++;
          if (displayCallsFifo === 1) {
            fifoWatch1Started.resolve();
            await releaseFifoWatch1.promise;
            return { code: 0, stdout: "100-200\t%3\t0\t999999\tbash\tbash\t1700000000\tshell\n", stderr: "" };
          }
          if (displayCallsFifo === 2) {
            fifoPoll0Started.resolve();
            await releaseFifoPoll0.promise;
            return { code: 0, stdout: "100-200\t%3\t0\t999999\tclaude\tbash\t1700000000\tClaude\n", stderr: "" };
          }
          return { code: 0, stdout: "100-200\t%3\t0\t999999\tbash\tbash\t1700000000\tshell\n", stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    const poll0FifoDone = createDeferred();
    const origFifoStatus = tmuxDriverFifo.status.bind(tmuxDriverFifo);
    let fifoStatusCount = 0;
    tmuxDriverFifo.status = async (session) => {
      const idx = ++fifoStatusCount;
      const res = await origFifoStatus(session);
      if (idx === 1) poll0FifoDone.resolve();
      return res;
    };
    const runFifo = makeContext({ cwd: repo, rootDir: root, driver: tmuxDriverFifo, clock: vClockFifo });
    await writeLane(
      runFifo.ctx.local,
      { ...makeLane({ handle: "r2-tmux-fifo", worktree: wtFifo, branch: "r2-tmux-fifo", session: tmuxSessionFifo }), mux: "tmux" },
    );
    const waitFifo = main(["wait", "--timeout", "4", "r2-tmux-fifo"], runFifo.ctx);
    await Promise.all([fifoWatch1Started.promise, fifoPoll0Started.promise]);
    await flushMicrotasks(16);
    releaseFifoWatch1.resolve();
    await flushMicrotasks(16);
    releaseFifoPoll0.resolve();
    await poll0FifoDone.promise;
    await flushMicrotasks(16);
    await vClockFifo.advanceBy(2000);
    expect(await waitFifo).toBe(3);
    expect(runFifo.getStderr()).toBe("r2-tmux-fifo: agent exited unexpectedly\n");
  });

  test("real-clock smoke check exercises production defaultClock with --timeout 0", async () => {
    const root = await makeTempDir();
    const repo = await createGitRepo(root);
    const driver = createTestDriver();
    const setup = makeContext({ cwd: repo, rootDir: root, driver });

    const wtDone = addGitWorktree(repo, "smoke-done");
    const wtWork = addGitWorktree(repo, "smoke-work");
    const sDone = await openSession(driver, wtDone);
    const sWork = await openSession(driver, wtWork);
    driver.setStatus(sDone, { state: "done" });
    driver.setStatus(sWork, { state: "working" });
    await writeLane(setup.ctx.local, makeLane({ handle: "smoke-done", worktree: wtDone, branch: "smoke-done", session: sDone }));
    await writeLane(setup.ctx.local, makeLane({ handle: "smoke-work", worktree: wtWork, branch: "smoke-work", session: sWork }));

    const runOk = makeContext({ cwd: repo, rootDir: root, driver });
    expect(await runWait(runOk.ctx, { flags: { timeout: "0" }, positionals: { worktrees: ["smoke-done"] } })).toBe(0);
    expect(runOk.getStderr()).toBe("smoke-done: done (0s)\n");

    const runTo = makeContext({ cwd: repo, rootDir: root, driver });
    expect(await runWait(runTo.ctx, { flags: { timeout: "0" }, positionals: { worktrees: ["smoke-work"] } })).toBe(1);
    expect(runTo.getStderr()).toBe("Timeout waiting for: smoke-work\n");
  });
});
