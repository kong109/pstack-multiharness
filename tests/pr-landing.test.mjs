import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  classifyPullRequest,
  main,
  parsePrRef,
} from "../plugins/pstack/skills/poteto-mode/scripts/pr-landing.mjs";

const tempDirs = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), "pstack-pr-landing-"));
  tempDirs.push(dir);
  return dir;
}

function makePr(overrides = {}) {
  return {
    number: 123,
    url: "https://github.com/owner/repo/pull/123",
    state: "OPEN",
    isDraft: false,
    headRefOid: "abc1234999999999999999999999999999999999",
    baseRefName: "main",
    reviewDecision: "APPROVED",
    mergeCommit: null,
    autoMergeRequest: null,
    mergeQueueEntry: null,
    commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] },
    timelineItems: { nodes: [] },
    ...overrides,
  };
}

function graphqlOk(pr) {
  return {
    status: 0,
    stdout: JSON.stringify({ data: { repository: { pullRequest: pr } } }),
    stderr: "",
  };
}

function makeRunner({ graphql = [], runs = [], startNow = 1_000_000 } = {}) {
  const calls = [];
  const sleeps = [];
  const out = [];
  const err = [];
  let time = startNow;
  let graphqlIdx = 0;
  let runsIdx = 0;

  const deps = {
    gh(args) {
      calls.push(args);
      if (args[0] === "api" && args[1] === "graphql") {
        const next = graphql[Math.min(graphqlIdx, graphql.length - 1)];
        graphqlIdx += 1;
        return typeof next === "function" ? next(args) : next;
      }
      if (args[0] === "api" && typeof args[1] === "string" && args[1].includes("/actions/runs")) {
        const next = runs[Math.min(runsIdx, runs.length - 1)];
        runsIdx += 1;
        if (!next) return { status: 1, stdout: "", stderr: "no runs fixture" };
        return typeof next === "function" ? next(args) : next;
      }
      return { status: 1, stdout: "", stderr: `unexpected gh args: ${args.join(" ")}` };
    },
    async sleep(ms) {
      sleeps.push(ms);
      time += ms;
    },
    now() {
      return time;
    },
    write(line) {
      out.push(line);
    },
    error(line) {
      err.push(line);
    },
  };

  return { deps, calls, sleeps, out, err };
}

test("classifies every landing state including merged after prior queue drops", () => {
  const openNone = classifyPullRequest(makePr());
  expect(openNone.landing).toBe("none");
  expect(openNone.state).toBe("open");

  const draft = classifyPullRequest(makePr({ isDraft: true }));
  expect(draft.landing).toBe("none");
  expect(draft.state).toBe("draft");

  const auto = classifyPullRequest(makePr({ autoMergeRequest: { enabledAt: "2026-12-18T00:00:00Z" } }));
  expect(auto.landing).toBe("auto");

  const queued = classifyPullRequest(
    makePr({
      autoMergeRequest: { enabledAt: "2026-12-18T00:00:00Z" },
      mergeQueueEntry: { position: 2, state: "QUEUED" },
    })
  );
  expect(queued.landing).toBe("queued");

  const dropped = classifyPullRequest(
    makePr({
      autoMergeRequest: { enabledAt: "2026-12-18T00:00:00Z" },
      timelineItems: {
        nodes: [
          { __typename: "AddedToMergeQueueEvent", createdAt: "2026-12-18T01:00:00Z" },
          { __typename: "RemovedFromMergeQueueEvent", createdAt: "2026-12-18T01:10:00Z", reason: "failed checks" },
        ],
      },
    })
  );
  expect(dropped.landing).toBe("dropped");
  expect(dropped.reason).toBe("failed_checks");
  expect(dropped.addedAt).toBe("2026-12-18T01:00:00Z");
  expect(dropped.removedAt).toBe("2026-12-18T01:10:00Z");

  const requestedAgain = classifyPullRequest(
    makePr({
      autoMergeRequest: { enabledAt: "2026-12-18T01:20:00Z" },
      timelineItems: {
        nodes: [
          { __typename: "AddedToMergeQueueEvent", createdAt: "2026-12-18T01:00:00Z" },
          { __typename: "RemovedFromMergeQueueEvent", createdAt: "2026-12-18T01:10:00Z", reason: "failed_checks" },
        ],
      },
    })
  );
  expect(requestedAgain.landing).toBe("auto");
  expect(requestedAgain.removedAt).toBeNull();

  const mergedAfterRemoval = classifyPullRequest(
    makePr({
      state: "MERGED",
      mergeCommit: { oid: "89abcde111111111111111111111111111111111" },
      timelineItems: {
        nodes: [
          { __typename: "AddedToMergeQueueEvent", createdAt: "2026-12-18T02:00:00Z" },
          { __typename: "RemovedFromMergeQueueEvent", createdAt: "2026-12-18T02:05:00Z", reason: "merged" },
        ],
      },
    })
  );
  expect(mergedAfterRemoval.landing).toBe("merged");
  expect(mergedAfterRemoval.state).toBe("merged");
  expect(mergedAfterRemoval.commit).toBe("89abcde");

  const removedAsMergedWhileStillOpen = classifyPullRequest(
    makePr({
      timelineItems: {
        nodes: [
          { __typename: "AddedToMergeQueueEvent", createdAt: "2026-12-18T02:00:00Z" },
          { __typename: "RemovedFromMergeQueueEvent", createdAt: "2026-12-18T02:05:00Z", reason: "merged" },
        ],
      },
    })
  );
  expect(removedAsMergedWhileStillOpen.landing).toBe("none");

  const closed = classifyPullRequest(makePr({ state: "CLOSED" }));
  expect(closed.landing).toBe("closed");
  expect(closed.state).toBe("closed");
});

test("drop reports failed merge-queue runs for that PR, newest first, up to three, and ignores others", async () => {
  const pr = makePr({
    number: 125,
    headRefOid: "0a1b2c3fffffffffffffffffffffffffffffffff",
    baseRefName: "main",
    timelineItems: {
      nodes: [
        { __typename: "AddedToMergeQueueEvent", createdAt: "2026-12-18T03:00:00Z" },
        { __typename: "RemovedFromMergeQueueEvent", createdAt: "2026-12-18T03:05:00Z", reason: "failed_checks" },
      ],
    },
  });

  const runner = makeRunner({
    graphql: [graphqlOk(pr)],
    runs: [
      {
        status: 0,
        stdout: JSON.stringify({
          workflow_runs: [
            {
              head_branch: "gh-readonly-queue/main/pr-125-aaa",
              conclusion: "success",
              created_at: "2026-12-18T03:04:00Z",
              html_url: "https://github.com/owner/repo/actions/runs/100",
            },
            {
              head_branch: "gh-readonly-queue/main/pr-999-bbb",
              conclusion: "failure",
              created_at: "2026-12-18T03:04:30Z",
              html_url: "https://github.com/owner/repo/actions/runs/200",
            },
            {
              head_branch: "gh-readonly-queue/main/pr-125-ccc",
              conclusion: "failure",
              created_at: "2026-12-18T03:01:00Z",
              html_url: "https://github.com/owner/repo/actions/runs/775",
            },
            {
              head_branch: "gh-readonly-queue/main/pr-125-ddd",
              conclusion: "timed_out",
              created_at: "2026-12-18T03:03:00Z",
              html_url: "https://github.com/owner/repo/actions/runs/777",
            },
            {
              head_branch: "gh-readonly-queue/main/pr-125-eee",
              conclusion: "cancelled",
              created_at: "2026-12-18T03:02:00Z",
              html_url: "https://github.com/owner/repo/actions/runs/776",
            },
            {
              head_branch: "gh-readonly-queue/main/pr-125-fff",
              conclusion: "startup_failure",
              created_at: "2026-12-18T03:00:30Z",
              html_url: "https://github.com/owner/repo/actions/runs/774",
            },
          ],
        }),
        stderr: "",
      },
    ],
  });

  const code = await main(["status", "owner/repo#125"], runner.deps);
  expect(code).toBe(0);
  expect(runner.out).toEqual([
    "pr owner/repo#125 state=open head=0a1b2c3 ci=success review=approved queue=dropped reason=failed_checks " +
      "at=2026-12-18T03:05:00Z " +
      "run=https://github.com/owner/repo/actions/runs/777 " +
      "run=https://github.com/owner/repo/actions/runs/776 " +
      "run=https://github.com/owner/repo/actions/runs/775",
  ]);
  expect(runner.calls[1]).toEqual([
    "api",
    "repos/owner/repo/actions/runs?event=merge_group&per_page=100&created=2026-12-18T03:00:00Z..2026-12-18T03:05:00Z",
  ]);

  const failRuns = makeRunner({
    graphql: [graphqlOk(pr)],
    runs: [{ status: 1, stdout: "", stderr: "rate limited" }],
  });
  expect(await main(["status", "owner/repo#125"], failRuns.deps)).toBe(0);
  expect(failRuns.out).toEqual([
    "pr owner/repo#125 state=open head=0a1b2c3 ci=success review=approved queue=dropped reason=failed_checks at=2026-12-18T03:05:00Z",
  ]);
});

test("status prints exact lines and stays stable when merge queue position changes", async () => {
  const fixtures = [
    makePr({ number: 123, headRefOid: "abc1234000", reviewDecision: "APPROVED" }),
    makePr({
      number: 124,
      headRefOid: "def5678000",
      reviewDecision: "REVIEW_REQUIRED",
      commits: { nodes: [{ commit: { statusCheckRollup: { state: "EXPECTED" } } }] },
      mergeQueueEntry: { position: 3, state: "QUEUED" },
    }),
    makePr({
      number: 125,
      headRefOid: "0a1b2c3000",
      reviewDecision: "APPROVED",
      timelineItems: {
        nodes: [
          { __typename: "AddedToMergeQueueEvent", createdAt: "2026-12-18T03:00:00Z" },
          { __typename: "RemovedFromMergeQueueEvent", createdAt: "2026-12-18T03:05:00Z", reason: "failed_checks" },
        ],
      },
    }),
    makePr({
      number: 126,
      isDraft: true,
      headRefOid: "4d5e6f7000",
      reviewDecision: null,
      commits: { nodes: [{ commit: { statusCheckRollup: { state: "ERROR" } } }] },
    }),
    makePr({
      number: 127,
      state: "MERGED",
      mergeCommit: { oid: "89abcde000" },
    }),
    makePr({ number: 128, state: "CLOSED" }),
  ];

  const runner = makeRunner({
    graphql: fixtures.map((pr) => graphqlOk(pr)),
    runs: [
      {
        status: 0,
        stdout: JSON.stringify({
          workflow_runs: [
            {
              head_branch: "gh-readonly-queue/main/pr-125-xyz",
              conclusion: "failure",
              created_at: "2026-12-18T03:02:00Z",
              html_url: "https://github.com/owner/repo/actions/runs/777",
            },
          ],
        }),
        stderr: "",
      },
    ],
  });

  const code = await main(
    [
      "status",
      "owner/repo#123",
      "https://github.com/owner/repo/pull/124",
      "owner/repo#125",
      "owner/repo#126",
      "owner/repo#127",
      "owner/repo#128",
    ],
    runner.deps
  );

  expect(code).toBe(0);
  expect(runner.out).toEqual([
    "pr owner/repo#123 state=open head=abc1234 ci=success review=approved queue=none",
    "pr owner/repo#124 state=open head=def5678 ci=pending review=required queue=queued",
    "pr owner/repo#125 state=open head=0a1b2c3 ci=success review=approved queue=dropped reason=failed_checks at=2026-12-18T03:05:00Z run=https://github.com/owner/repo/actions/runs/777",
    "pr owner/repo#126 state=draft head=4d5e6f7 ci=failure review=none queue=none",
    "pr owner/repo#127 state=merged commit=89abcde",
    "pr owner/repo#128 state=closed",
  ]);

  const pos1 = makeRunner({
    graphql: [
      graphqlOk(
        makePr({
          number: 124,
          headRefOid: "def5678000",
          reviewDecision: "REVIEW_REQUIRED",
          commits: { nodes: [{ commit: { statusCheckRollup: { state: "PENDING" } } }] },
          mergeQueueEntry: { position: 5, state: "QUEUED" },
        })
      ),
    ],
  });
  const pos2 = makeRunner({
    graphql: [
      graphqlOk(
        makePr({
          number: 124,
          headRefOid: "def5678000",
          reviewDecision: "REVIEW_REQUIRED",
          commits: { nodes: [{ commit: { statusCheckRollup: { state: "PENDING" } } }] },
          mergeQueueEntry: { position: 1, state: "QUEUED" },
        })
      ),
    ],
  });
  expect(await main(["status", "owner/repo#124"], pos1.deps)).toBe(0);
  expect(await main(["status", "owner/repo#124"], pos2.deps)).toBe(0);
  expect(pos1.out).toEqual(pos2.out);

  const jsonRunner = makeRunner({
    graphql: [
      graphqlOk(
        makePr({
          number: 123,
          reviewDecision: "CHANGES_REQUESTED",
          commits: { nodes: [{ commit: { statusCheckRollup: null } }] },
        })
      ),
    ],
  });
  expect(await main(["status", "--json", "owner/repo#123"], jsonRunner.deps)).toBe(0);
  const parsed = JSON.parse(jsonRunner.out.join("\n"));
  expect(parsed).toHaveLength(1);
  expect(parsed[0]).toMatchObject({
    ref: "owner/repo#123",
    state: "open",
    landing: "none",
    ci: "none",
    review: "changes",
  });
});

test("--carry skips gh for merged PRs, falls back on failure, and prints unavailable when absent", async () => {
  const dir = makeTempDir();
  const carryFile = join(dir, "poll-prev");
  writeFileSync(
    carryFile,
    [
      "PRS:",
      "pr owner/repo#127 state=merged commit=89abcde",
      "pr owner/repo#124 state=open head=def5678 ci=pending review=required queue=queued",
    ].join("\r\n") + "\r\n",
    "utf8"
  );

  const runner = makeRunner({
    graphql: [
      { status: 1, stdout: "", stderr: "network error" },
      { status: 1, stdout: "", stderr: "network error" },
    ],
  });

  const code = await main(
    [
      "status",
      "--carry",
      carryFile,
      "owner/repo#127",
      "owner/repo#124",
      "owner/repo#129",
    ],
    runner.deps
  );

  expect(code).toBe(0);
  expect(runner.calls).toHaveLength(2);
  expect(runner.out).toEqual([
    "pr owner/repo#127 state=merged commit=89abcde",
    "pr owner/repo#124 state=open head=def5678 ci=pending review=required queue=queued",
    "pr owner/repo#129 unavailable",
  ]);

  const missingCarry = makeRunner({
    graphql: [{ status: 1, stdout: "", stderr: "offline" }],
  });
  expect(
    await main(
      ["status", "--carry", join(dir, "does-not-exist"), "owner/repo#130"],
      missingCarry.deps
    )
  ).toBe(0);
  expect(missingCarry.out).toEqual(["pr owner/repo#130 unavailable"]);
});

test("wait handles MERGED, DROPPED, transient drop, CLOSED, CHANGED, IDLE, TIMEOUT, and UNAVAILABLE", async () => {
  const queuedPr = makePr({ mergeQueueEntry: { position: 1, state: "QUEUED" } });
  const autoPr = makePr({ autoMergeRequest: { enabledAt: "2026-12-18T00:00:00Z" } });
  const mergedPr = makePr({ state: "MERGED", mergeCommit: { oid: "89abcde123" } });
  const droppedPr = makePr({
    timelineItems: {
      nodes: [
        { __typename: "AddedToMergeQueueEvent", createdAt: "2026-12-18T03:00:00Z" },
        { __typename: "RemovedFromMergeQueueEvent", createdAt: "2026-12-18T03:05:00Z", reason: "failed_checks" },
      ],
    },
  });

  const merged = makeRunner({
    graphql: [
      graphqlOk(queuedPr),
      { status: 1, stdout: "", stderr: "transient 502" },
      graphqlOk(autoPr),
      graphqlOk(mergedPr),
    ],
  });
  expect(await main(["wait", "--interval-seconds", "30", "owner/repo#123"], merged.deps)).toBe(0);
  expect(merged.out).toEqual(["MERGED owner/repo#123 commit=89abcde"]);
  expect(merged.sleeps).toEqual([30_000, 30_000, 30_000]);

  const transientDrop = makeRunner({
    graphql: [graphqlOk(droppedPr), graphqlOk(queuedPr), graphqlOk(mergedPr)],
  });
  expect(
    await main(["wait", "--interval-seconds", "60", "owner/repo#123"], transientDrop.deps)
  ).toBe(0);
  expect(transientDrop.out).toEqual(["MERGED owner/repo#123 commit=89abcde"]);
  expect(transientDrop.sleeps).toEqual([15_000, 60_000]);

  const confirmedDrop = makeRunner({
    graphql: [graphqlOk(droppedPr), graphqlOk(droppedPr)],
    runs: [
      {
        status: 0,
        stdout: JSON.stringify({
          workflow_runs: [
            {
              head_branch: "gh-readonly-queue/main/pr-123-abc",
              conclusion: "failure",
              created_at: "2026-12-18T03:02:00Z",
              html_url: "https://github.com/owner/repo/actions/runs/777",
            },
          ],
        }),
        stderr: "",
      },
    ],
  });
  expect(
    await main(["wait", "--interval-seconds", "60", "owner/repo#123"], confirmedDrop.deps)
  ).toBe(3);
  expect(confirmedDrop.out).toEqual([
    "DROPPED owner/repo#123 reason=failed_checks at=2026-12-18T03:05:00Z run=https://github.com/owner/repo/actions/runs/777",
  ]);
  expect(confirmedDrop.sleeps).toEqual([15_000]);

  const closed = makeRunner({ graphql: [graphqlOk(makePr({ state: "CLOSED" }))] });
  expect(await main(["wait", "owner/repo#123"], closed.deps)).toBe(4);
  expect(closed.out).toEqual(["CLOSED owner/repo#123"]);

  const changed = makeRunner({
    graphql: [graphqlOk(makePr({ headRefOid: "fedcba9876543210" }))],
  });
  expect(await main(["wait", "--head", "abc1234", "owner/repo#123"], changed.deps)).toBe(5);
  expect(changed.out).toEqual(["CHANGED owner/repo#123 head=fedcba9"]);

  const otherHeadMerged = makeRunner({
    graphql: [
      graphqlOk(
        makePr({ state: "MERGED", mergeCommit: { oid: "89abcde123" }, headRefOid: "fedcba9876543210" })
      ),
    ],
  });
  expect(await main(["wait", "--head", "abc1234", "owner/repo#123"], otherHeadMerged.deps)).toBe(5);
  expect(otherHeadMerged.out).toEqual(["CHANGED owner/repo#123 head=fedcba9 state=merged"]);

  const verifiedHeadMerged = makeRunner({ graphql: [graphqlOk(mergedPr)] });
  expect(await main(["wait", "--head", "ABC1234", "owner/repo#123"], verifiedHeadMerged.deps)).toBe(0);
  expect(verifiedHeadMerged.out).toEqual(["MERGED owner/repo#123 commit=89abcde"]);

  const idle = makeRunner({ graphql: [graphqlOk(makePr()), graphqlOk(makePr())] });
  expect(await main(["wait", "--interval-seconds", "10", "owner/repo#123"], idle.deps)).toBe(6);
  expect(idle.out).toEqual(["IDLE owner/repo#123"]);

  const timedOut = makeRunner({ graphql: [graphqlOk(queuedPr)] });
  expect(
    await main(
      ["wait", "--timeout-minutes", "1", "--interval-seconds", "60", "owner/repo#123"],
      timedOut.deps
    )
  ).toBe(7);
  expect(timedOut.out).toEqual([
    "TIMEOUT owner/repo#123 pr owner/repo#123 state=open head=abc1234 ci=success review=approved queue=queued",
  ]);
  expect(timedOut.calls).toHaveLength(2);

  const mergedAtDeadline = makeRunner({ graphql: [graphqlOk(queuedPr), graphqlOk(mergedPr)] });
  expect(
    await main(
      ["wait", "--timeout-minutes", "1", "--interval-seconds", "60", "owner/repo#123"],
      mergedAtDeadline.deps
    )
  ).toBe(0);
  expect(mergedAtDeadline.out).toEqual(["MERGED owner/repo#123 commit=89abcde"]);

  const neverRead = makeRunner({ graphql: [{ status: 1, stdout: "", stderr: "api down" }] });
  expect(
    await main(
      ["wait", "--timeout-minutes", "0", "owner/repo#123"],
      neverRead.deps
    )
  ).toBe(7);
  expect(neverRead.out).toEqual(["TIMEOUT owner/repo#123 pr owner/repo#123 unavailable"]);

  const unavailable = makeRunner({
    graphql: [{ status: 1, stdout: "", stderr: "api down" }],
  });
  expect(
    await main(["wait", "--interval-seconds", "5", "owner/repo#123"], unavailable.deps)
  ).toBe(1);
  expect(unavailable.out).toEqual(["UNAVAILABLE owner/repo#123 api down"]);
  expect(unavailable.calls).toHaveLength(5);
});

test("parses both reference forms and rejects malformed references or bad usage with exit 2", async () => {
  expect(parsePrRef("owner/repo#123")).toEqual({
    owner: "owner",
    repo: "repo",
    number: 123,
    id: "owner/repo#123",
  });
  expect(parsePrRef("https://github.com/owner/repo/pull/123")).toEqual({
    owner: "owner",
    repo: "repo",
    number: 123,
    id: "owner/repo#123",
  });
  expect(parsePrRef("owner/repo#0")).toBeNull();
  expect(parsePrRef("https://github.com/owner/repo/issues/123")).toBeNull();
  expect(parsePrRef("not-a-pr")).toBeNull();

  for (const args of [
    [],
    ["bogus"],
    ["status"],
    ["status", "not-a-pr"],
    ["status", "--unknown", "owner/repo#1"],
    ["wait"],
    ["wait", "owner/repo#1", "owner/repo#2"],
    ["wait", "https://github.com/owner/repo/issues/1"],
    ["wait", "--timeout-minutes", "-1", "owner/repo#1"],
    ["wait", "--interval-seconds", "abc", "owner/repo#1"],
  ]) {
    const runner = makeRunner();
    expect(await main(args, runner.deps), `expected exit 2 for ${args.join(" ")}`).toBe(2);
    expect(runner.err.length).toBeGreaterThan(0);
    expect(runner.calls).toHaveLength(0);
  }

  const badOption = makeRunner();
  expect(await main(["wait", "--timeout", "1", "owner/repo#1"], badOption.deps)).toBe(2);
  expect(badOption.err[0]).toContain("--timeout");
  expect(badOption.err.at(-1)).toBe(
    "usage: pr-landing.mjs wait [--head <sha>] [--timeout-minutes <n>] [--interval-seconds <n>] <pr>",
  );
});

const jobUrl = (job) => `https://github.com/owner/repo/actions/runs/9/job/${job}`;

function checks(state, ...runs) {
  return {
    statusCheckRollup: {
      state,
      contexts: {
        nodes: runs.map(([detailsUrl, ...annotations]) => ({
          __typename: "CheckRun",
          detailsUrl,
          annotations: { nodes: annotations },
        })),
      },
    },
  };
}

const warning = (title, message = "failed, then passed alone") => ({
  annotationLevel: "WARNING",
  title,
  message,
});

const retriedId = (test, url) => createHash("sha256").update(JSON.stringify([test, url])).digest("hex").slice(0, 8);
const retriedIds = (...pairs) => pairs.map(([test, url]) => retriedId(test, url)).sort().join(",");

test("a warning that CI titles FLAKY shows as retried on the line and in the JSON of an open pull request", async () => {
  const pr = makePr({
    commits: {
      nodes: [
        {
          commit: checks(
            "SUCCESS",
            [
              jobUrl(1),
              warning("", "Node.js 20 is deprecated."),
              warning("FLAKY: ui::resize", "resize_keeps_ratio failed (exit 101),\n then passed rerun alone."),
            ],
            [
              jobUrl(2),
              { annotationLevel: "NOTICE", title: "FLAKY: a notice", message: "x" },
              { annotationLevel: "FAILURE", title: "FLAKY: an error", message: "x" },
              warning("flaky: lower case"),
              warning("NOT FLAKY: prefixed"),
              warning("FLAKY:"),
              warning("FLAKY:   "),
            ],
            [null, warning("FLAKY: no job to cite")],
            [jobUrl(3), warning("FLAKY:  net::retry \n twice ")]
          ),
        },
      ],
    },
  });
  const expected = [
    {
      id: retriedId("ui::resize", jobUrl(1)),
      test: "ui::resize",
      url: jobUrl(1),
      text: "resize_keeps_ratio failed (exit 101), then passed rerun alone.",
    },
    { id: retriedId("net::retry twice", jobUrl(3)), test: "net::retry twice", url: jobUrl(3), text: "failed, then passed alone" },
  ];
  expect(classifyPullRequest(pr).retried).toEqual(expected);

  const text = makeRunner({ graphql: [graphqlOk(pr)] });
  expect(await main(["status", "owner/repo#123"], text.deps)).toBe(0);
  expect(text.out).toEqual([
    `pr owner/repo#123 state=open head=abc1234 ci=success review=approved queue=none retried=2 retried-ids=${retriedIds(["ui::resize", jobUrl(1)], ["net::retry twice", jobUrl(3)])}`,
  ]);

  const json = makeRunner({ graphql: [graphqlOk(pr)] });
  expect(await main(["status", "--json", "owner/repo#123"], json.deps)).toBe(0);
  expect(JSON.parse(json.out.join("\n"))[0].retried).toEqual(expected);
});

test("a pull request with no FLAKY warning keeps its line, with and without check runs in the answer", async () => {
  const bare = makeRunner({ graphql: [graphqlOk(makePr())] });
  expect(await main(["status", "--json", "owner/repo#123"], bare.deps)).toBe(0);
  const [entry] = JSON.parse(bare.out.join("\n"));
  expect(entry.line).toBe(
    "pr owner/repo#123 state=open head=abc1234 ci=success review=approved queue=none"
  );
  expect(entry.retried).toEqual([]);

  const quiet = makeRunner({
    graphql: [
      graphqlOk(
        makePr({
          commits: {
            nodes: [{ commit: checks("SUCCESS", [jobUrl(1), warning("", "Node.js 20 is deprecated.")]) }],
          },
        })
      ),
    ],
  });
  expect(await main(["status", "owner/repo#123"], quiet.deps)).toBe(0);
  expect(quiet.out).toEqual([
    "pr owner/repo#123 state=open head=abc1234 ci=success review=approved queue=none",
  ]);
});

test("a merged pull request counts the warnings of its head and of its merge commit once each, and wait reports them", async () => {
  const merged = makePr({
    state: "MERGED",
    mergeCommit: {
      oid: "89abcdef00000000000000000000000000000000",
      ...checks(
        "SUCCESS",
        [jobUrl(7), warning("FLAKY: ui::resize"), warning("FLAKY: ui::resize", "a second line for the same test")],
        [jobUrl(8), warning("FLAKY: feed::resync")]
      ),
    },
    commits: {
      nodes: [{ commit: checks("SUCCESS", [jobUrl(1), warning("FLAKY: ui::resize")], [jobUrl(7), warning("FLAKY: ui::resize")]) }],
    },
  });
  expect(classifyPullRequest(merged).retried.map(({ test, url }) => [test, url])).toEqual([
    ["ui::resize", jobUrl(1)],
    ["ui::resize", jobUrl(7)],
    ["feed::resync", jobUrl(8)],
  ]);

  const ids = retriedIds(["ui::resize", jobUrl(1)], ["ui::resize", jobUrl(7)], ["feed::resync", jobUrl(8)]);
  const mergedLine = `pr owner/repo#123 state=merged commit=89abcde retried=3 retried-ids=${ids}`;
  const status = makeRunner({ graphql: [graphqlOk(merged)] });
  expect(await main(["status", "owner/repo#123"], status.deps)).toBe(0);
  expect(status.out).toEqual([mergedLine]);

  const waited = makeRunner({ graphql: [graphqlOk(merged)] });
  expect(await main(["wait", "owner/repo#123"], waited.deps)).toBe(0);
  expect(waited.out).toEqual([`MERGED owner/repo#123 commit=89abcde retried=3 retried-ids=${ids}`]);

  const open = makePr({ mergeCommit: merged.mergeCommit, commits: merged.commits });
  expect(classifyPullRequest(open).retried.map(({ url }) => url)).toEqual([jobUrl(1), jobUrl(7)]);

  const dir = makeTempDir();
  const carryFile = join(dir, "poll-prev");
  writeFileSync(carryFile, `${mergedLine}\n`, "utf8");
  const carried = makeRunner({ graphql: [] });
  expect(await main(["status", "--carry", carryFile, "owner/repo#123"], carried.deps)).toBe(0);
  expect(carried.calls).toHaveLength(0);
  expect(carried.out).toEqual([mergedLine]);

  const carriedJson = makeRunner({ graphql: [] });
  expect(await main(["status", "--carry", carryFile, "--json", "owner/repo#123"], carriedJson.deps)).toBe(0);
  expect(JSON.parse(carriedJson.out.join("\n"))[0].retriedIds).toEqual(ids.split(","));
});
