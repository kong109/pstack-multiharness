import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  evaluateFlake,
  formatMarker,
  issueTitle,
  main,
  normalizeTestId,
  parseActionsUrl,
  parseMarkers,
} from "../plugins/pstack/skills/poteto-mode/scripts/flake.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const script = join(
  here,
  "..",
  "plugins",
  "pstack",
  "skills",
  "poteto-mode",
  "scripts",
  "flake.mjs"
);

function createFakeGitHub({
  defaultRepo = "acme/app",
  now = "2026-12-18T12:00:00.000Z",
  issuePageSize = 50,
  commentPageSize = 100,
  viewerAssociation = "OWNER",
} = {}) {
  let currentMs = Date.parse(now);
  const repos = new Map();
  const runs = new Map();
  const jobs = new Map();
  const pulls = new Map();
  const hooks = {};
  const calls = [];

  const stamp = () => `${new Date(currentMs).toISOString().slice(0, 19)}Z`;

  function repoState(name) {
    if (!repos.has(name)) {
      repos.set(name, { nextNumber: 1, labels: new Set(), issues: [] });
    }
    return repos.get(name);
  }

  function flagValue(args, flag) {
    const idx = args.indexOf(flag);
    return idx >= 0 ? args[idx + 1] : undefined;
  }

  function seedIssue(repoName, partial) {
    const state = repoState(repoName);
    const number = partial.number ?? state.nextNumber++;
    if (number >= state.nextNumber) state.nextNumber = number + 1;
    const labels = new Set(partial.labels ?? []);
    for (const label of labels) state.labels.add(label);
    const issue = {
      number,
      title: partial.title ?? `Issue #${number}`,
      state: partial.state ?? "OPEN",
      authorAssociation: partial.authorAssociation ?? "OWNER",
      body: partial.body ?? "",
      comments: (partial.comments ?? []).map((comment) => ({
        authorAssociation: comment.authorAssociation ?? "OWNER",
        createdAt: comment.createdAt ?? stamp(),
        body: comment.body ?? "",
      })),
      url: `https://github.com/${repoName}/issues/${number}`,
      createdAt: partial.createdAt ?? stamp(),
      closedAt: partial.closedAt ?? null,
      labels,
    };
    state.issues.push(issue);
    return issue;
  }

  function addRun(repoName, runId, data, attempt = null) {
    const key =
      attempt == null
        ? `repos/${repoName}/actions/runs/${runId}`
        : `repos/${repoName}/actions/runs/${runId}/attempts/${attempt}`;
    runs.set(key, data);
  }

  function addJob(repoName, jobId, data) {
    jobs.set(`repos/${repoName}/actions/jobs/${jobId}`, data);
  }

  function addPull(repoName, number, ...checkRuns) {
    pulls.set(`${repoName}#${number}`, {
      number,
      state: "OPEN",
      commits: {
        nodes: [
          {
            commit: {
              statusCheckRollup: {
                state: "SUCCESS",
                contexts: {
                  nodes: checkRuns.map(([detailsUrl, ...annotations]) => ({
                    __typename: "CheckRun",
                    detailsUrl,
                    annotations: { nodes: annotations },
                  })),
                },
              },
            },
          },
        ],
      },
    });
  }

  function movePull(fromRepo, number, toRepo) {
    pulls.get(`${fromRepo}#${number}`).url = `https://github.com/${toRepo}/pull/${number}`;
  }

  function pullPage(args) {
    const field = (name) =>
      args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1);
    const key = `${field("owner")}/${field("repo")}#${field("pr")}`;
    if (hooks.failPull === key) {
      return { status: 1, stdout: "", stderr: "HTTP 502: bad gateway" };
    }
    return {
      status: 0,
      stdout: JSON.stringify({
        data: { repository: { pullRequest: pulls.get(key) ?? null } },
      }),
      stderr: "",
    };
  }

  function serializeIssue(issue) {
    return {
      number: issue.number,
      title: issue.title,
      state: issue.state,
      body: issue.body,
      comments: issue.comments.map((comment) => ({ ...comment })),
      url: issue.url,
      createdAt: issue.createdAt,
      closedAt: issue.closedAt,
      labels: [...issue.labels].map((name) => ({ name })),
    };
  }

  function listPage(args) {
    const fields = new Map();
    for (let i = 2; i < args.length - 1; i += 1) {
      if (args[i] !== "-f") continue;
      const pair = args[i + 1];
      const eq = pair.indexOf("=");
      fields.set(pair.slice(0, eq), pair.slice(eq + 1));
      i += 1;
    }
    const repoName = `${fields.get("owner")}/${fields.get("name")}`;
    const matching = repoState(repoName)
      .issues.filter((issue) => issue.labels.has(fields.get("label")))
      .sort((a, b) => a.number - b.number);
    const start = Number(fields.get("after") ?? 0);
    const end = Math.min(start + issuePageSize, matching.length);
    const hasNextPage = end < matching.length;
    return {
      status: 0,
      stdout: JSON.stringify({
        data: {
          repository: {
            issues: {
              pageInfo: { hasNextPage, endCursor: hasNextPage ? String(end) : null },
              nodes: matching.slice(start, end).map((issue) => ({
                number: issue.number,
                title: issue.title,
                state: issue.state,
                body: issue.body,
                url: issue.url,
                createdAt: issue.createdAt,
                closedAt: issue.closedAt,
                authorAssociation: issue.authorAssociation,
                comments: {
                  pageInfo: {
                    hasNextPage: issue.comments.length > commentPageSize,
                  },
                  nodes: issue.comments
                    .slice(0, commentPageSize)
                    .map((comment) => ({ ...comment })),
                },
              })),
            },
          },
        },
      }),
      stderr: "",
    };
  }

  function gh(args, input = "") {
    const [group, sub] = args;
    calls.push(args);

    if (group === "repo" && sub === "view") {
      return { status: 0, stdout: `${defaultRepo}\n`, stderr: "" };
    }

    if (group === "api" && sub === "graphql") {
      return args.some((arg) => arg.startsWith("pr=")) ? pullPage(args) : listPage(args);
    }

    if (group === "api") {
      const endpoint = args[1];
      if (jobs.has(endpoint)) {
        return {
          status: 0,
          stdout: JSON.stringify(jobs.get(endpoint)),
          stderr: "",
        };
      }
      if (runs.has(endpoint)) {
        return {
          status: 0,
          stdout: JSON.stringify(runs.get(endpoint)),
          stderr: "",
        };
      }
      const issueRef = endpoint.match(/^repos\/([^/]+\/[^/]+)\/issues\/(\d+)$/);
      const issue =
        issueRef &&
        repoState(issueRef[1]).issues.find(
          (item) => item.number === Number(issueRef[2])
        );
      if (issue && flagValue(args, "--jq") === ".author_association") {
        return { status: 0, stdout: `${issue.authorAssociation}\n`, stderr: "" };
      }
      return { status: 1, stdout: "", stderr: `HTTP 404: ${endpoint}` };
    }

    if (group === "label" && sub === "create") {
      const label = args[2];
      const repoName = flagValue(args, "--repo") ?? defaultRepo;
      const state = repoState(repoName);
      if (state.labels.has(label)) {
        return {
          status: 1,
          stdout: "",
          stderr: `label with name "${label}" already exists`,
        };
      }
      state.labels.add(label);
      return { status: 0, stdout: "", stderr: "" };
    }

    if (group === "issue") {
      const repoName = flagValue(args, "--repo") ?? defaultRepo;
      const state = repoState(repoName);

      if (sub === "view") {
        const number = Number(args[2]);
        const issue = state.issues.find((item) => item.number === number);
        if (!issue) {
          return { status: 1, stdout: "", stderr: `issue #${number} not found` };
        }
        return {
          status: 0,
          stdout: JSON.stringify(serializeIssue(issue)),
          stderr: "",
        };
      }

      if (sub === "create") {
        hooks.beforeCreate?.(repoName);
        const title = flagValue(args, "--title") ?? "";
        const label = flagValue(args, "--label");
        const issue = seedIssue(repoName, {
          title,
          body: input,
          labels: label ? [label] : [],
          authorAssociation: viewerAssociation,
        });
        return { status: 0, stdout: `${issue.url}\n`, stderr: "" };
      }

      if (sub === "comment") {
        const number = Number(args[2]);
        const issue = state.issues.find((item) => item.number === number);
        if (!issue) {
          return { status: 1, stdout: "", stderr: `issue #${number} not found` };
        }
        if (hooks.failComment) {
          return { status: 1, stdout: "", stderr: "HTTP 502: Bad Gateway" };
        }
        hooks.beforeComment?.(repoName, issue);
        issue.comments.push({
          authorAssociation: viewerAssociation,
          createdAt: stamp(),
          body: input,
        });
        hooks.afterComment?.(issue);
        return { status: 0, stdout: "", stderr: "" };
      }

      if (sub === "edit") {
        const number = Number(args[2]);
        const issue = state.issues.find((item) => item.number === number);
        if (!issue) {
          return { status: 1, stdout: "", stderr: `issue #${number} not found` };
        }
        const label = flagValue(args, "--add-label");
        if (label && !hooks.skipLabelEdit) {
          issue.labels.add(label);
          state.labels.add(label);
        }
        return { status: 0, stdout: "", stderr: "" };
      }

      if (sub === "reopen") {
        const number = Number(args[2]);
        const issue = state.issues.find((item) => item.number === number);
        if (!issue) {
          return { status: 1, stdout: "", stderr: `issue #${number} not found` };
        }
        if (!hooks.skipReopen) {
          issue.state = "OPEN";
          issue.closedAt = null;
        }
        return { status: 0, stdout: "", stderr: "" };
      }

      if (sub === "close") {
        const number = Number(args[2]);
        const issue = state.issues.find((item) => item.number === number);
        if (!issue) {
          return { status: 1, stdout: "", stderr: `issue #${number} not found` };
        }
        if (hooks.skipClose) return { status: 0, stdout: "", stderr: "" };
        issue.state = "CLOSED";
        issue.closedAt = stamp();
        const comment = flagValue(args, "--comment");
        if (comment) {
          issue.comments.push({
            authorAssociation: "OWNER",
            createdAt: stamp(),
            body: comment,
          });
        }
        return { status: 0, stdout: "", stderr: "" };
      }
    }

    return {
      status: 1,
      stdout: "",
      stderr: `unsupported gh invocation: ${args.join(" ")}`,
    };
  }

  function runCli(argv, { localNow } = {}) {
    const stdout = [];
    const stderr = [];
    const code = main(argv, {
      gh,
      now: () => new Date(localNow ?? currentMs),
      write: (line) => stdout.push(line),
      error: (line) => stderr.push(line),
    });
    return { code, stdout, stderr };
  }

  function runJson(argv, options) {
    const out = runCli(argv, options);
    return {
      ...out,
      json: out.stdout.length > 0 ? JSON.parse(out.stdout.join("\n")) : null,
    };
  }

  return {
    gh,
    hooks,
    calls,
    seedIssue,
    addRun,
    addJob,
    addPull,
    movePull,
    runCli,
    runJson,
    issues: (repoName = defaultRepo) => repoState(repoName).issues,
    labels: (repoName = defaultRepo) => repoState(repoName).labels,
    setNow: (iso) => {
      currentMs = Date.parse(iso);
    },
    advanceHours: (hours) => {
      currentMs += hours * 3_600_000;
    },
    advanceDays: (days) => {
      currentMs += days * 24 * 3_600_000;
    },
  };
}

test("first record creates a watch issue, second record moves it to fix-due", () => {
  const fx = createFakeGitHub();
  fx.addRun("acme/app", "1001", {
    event: "pull_request",
    head_branch: "feat/x",
    run_started_at: "2026-12-18T11:40:00Z",
    updated_at: "2026-12-18T11:51:10Z",
    conclusion: "failure",
    run_attempt: 1,
    pull_requests: [{ number: 42 }],
  });
  fx.addRun("acme/app", "1002", {
    event: "push",
    head_branch: "main",
    run_started_at: "2026-12-18T11:55:00Z",
    updated_at: "2026-12-18T12:00:00Z",
    conclusion: "failure",
    run_attempt: 1,
    pull_requests: [],
  });

  const first = fx.runJson([
    "record",
    "--test",
    "crate::net::timeout_test",
    "--url",
    "https://github.com/acme/app/actions/runs/1001",
  ]);
  expect(first.code).toBe(0);
  expect(first.stderr).toEqual([]);
  expect(first.json).toEqual({
    result: "recorded",
    repo: "acme/app",
    number: 1,
    issue: "https://github.com/acme/app/issues/1",
    test: "crate::net::timeout_test",
    created: true,
    reopened: false,
    occurrences: 1,
    queueDrops: 0,
    minutes: 12,
    status: "watch",
    holder: null,
    next: "rerun",
  });
  expect(fx.issues()).toHaveLength(1);
  expect(fx.issues()[0].labels.has("flake")).toBe(true);
  expect(fx.issues()[0].title).toBe("flake: crate::net::timeout_test");
  expect(parseMarkers(fx.issues()[0].body)).toEqual([
    { v: 1, type: "test", test: "crate::net::timeout_test" },
  ]);

  const second = fx.runJson([
    "record",
    "--test",
    "crate::net::timeout_test",
    "--url",
    "https://github.com/acme/app/actions/runs/1002",
    "--note",
    "socket reset on retry",
  ]);
  expect(second.code).toBe(0);
  expect(second.json).toMatchObject({
    result: "recorded",
    number: 1,
    created: false,
    occurrences: 2,
    minutes: 17,
    status: "fix-due",
    next: "fix",
  });
  expect(fx.issues()).toHaveLength(1);
  expect(fx.issues()[0].comments).toHaveLength(2);
  expect(fx.issues()[0].comments[1].body).toContain("socket reset on retry");
});

test("duplicate failures and run-vs-job URLs of the same run add no comment", () => {
  const fx = createFakeGitHub();
  fx.addRun("acme/app", "2001", {
    event: "pull_request",
    head_branch: "fix/a",
    run_started_at: "2026-12-18T10:00:00Z",
    updated_at: "2026-12-18T10:09:00Z",
    conclusion: "failure",
    run_attempt: 1,
    pull_requests: [{ number: 7 }],
  });
  fx.addJob("acme/app", "9001", {
    name: "unit-tests",
    runner_name: "ubuntu-24.04",
    started_at: "2026-12-18T10:01:00Z",
    completed_at: "2026-12-18T10:08:30Z",
    conclusion: "failure",
    run_attempt: 1,
  });

  const first = fx.runJson([
    "record",
    "--test",
    "auth::session_refresh",
    "--url",
    "https://github.com/acme/app/actions/runs/2001?pr=7#step:5:1",
  ]);
  expect(first.code).toBe(0);
  expect(first.json.result).toBe("recorded");
  expect(fx.issues()[0].comments).toHaveLength(1);

  const exactDup = fx.runJson([
    "record",
    "--test",
    "auth::session_refresh",
    "--url",
    "https://github.com/acme/app/actions/runs/2001",
  ]);
  expect(exactDup.code).toBe(0);
  expect(exactDup.json.result).toBe("duplicate");
  expect(exactDup.json.occurrences).toBe(1);
  expect(fx.issues()[0].comments).toHaveLength(1);

  const jobDup = fx.runJson([
    "record",
    "--test",
    "auth::session_refresh",
    "--url",
    "https://github.com/acme/app/actions/runs/2001/job/9001#step:3:1",
  ]);
  expect(jobDup.code).toBe(0);
  expect(jobDup.json.result).toBe("duplicate");
  expect(jobDup.json.occurrences).toBe(1);
  expect(fx.issues()[0].comments).toHaveLength(1);
});

test("merge_group run records as queue-drop with PR from branch name and is fix-due immediately", () => {
  const fx = createFakeGitHub();
  fx.addRun("acme/app", "3001", {
    event: "merge_group",
    head_branch: "gh-readonly-queue/main/pr-123-abcdef1234",
    run_started_at: "2026-12-18T09:00:00Z",
    updated_at: "2026-12-18T09:54:05Z",
    conclusion: "failure",
    run_attempt: 1,
    pull_requests: [],
  });
  fx.addJob("acme/app", "3009", {
    name: "linux-test",
    runner_name: "gh-runner-7",
    started_at: "2026-12-18T09:00:00Z",
    completed_at: "2026-12-18T09:54:05Z",
    conclusion: "failure",
    run_attempt: 1,
  });

  const res = fx.runJson([
    "record",
    "--test",
    "queue::merge_race",
    "--url",
    "https://github.com/acme/app/actions/runs/3001/job/3009",
  ]);
  expect(res.code).toBe(0);
  expect(res.json).toMatchObject({
    result: "recorded",
    created: true,
    occurrences: 1,
    queueDrops: 1,
    minutes: 55,
    status: "fix-due",
    next: "fix",
  });
  const markers = parseMarkers(fx.issues()[0].comments[0].body);
  expect(markers[0]).toMatchObject({
    type: "occurrence",
    kind: "queue-drop",
    pr: 123,
    runner: "gh-runner-7",
    minutes: 55,
  });
});

test("closed issue stays closed for failure started before close and reopens with recurrence after close", () => {
  const fx = createFakeGitHub({ now: "2026-12-18T12:00:00.000Z" });
  fx.seedIssue("acme/app", {
    number: 5,
    title: "flake: cache::evict",
    state: "CLOSED",
    createdAt: "2026-12-01T00:00:00Z",
    closedAt: "2026-12-18T10:00:00Z",
    labels: ["flake"],
    body: formatMarker({ v: 1, type: "test", test: "cache::evict" }),
  });

  fx.addRun("acme/app", "4001", {
    event: "pull_request",
    head_branch: "old-pr",
    run_started_at: "2026-12-18T09:45:00Z",
    updated_at: "2026-12-18T10:15:00Z",
    conclusion: "failure",
    run_attempt: 1,
    pull_requests: [],
  });

  const beforeClose = fx.runJson([
    "record",
    "--test",
    "cache::evict",
    "--url",
    "https://github.com/acme/app/actions/runs/4001",
  ]);
  expect(beforeClose.code).toBe(0);
  expect(beforeClose.json).toMatchObject({
    result: "recorded",
    number: 5,
    reopened: false,
    status: "closed",
    next: "rerun",
  });
  expect(fx.issues()[0].state).toBe("CLOSED");

  fx.addRun("acme/app", "4002", {
    event: "pull_request",
    head_branch: "new-pr",
    run_started_at: "2026-12-18T10:30:00Z",
    updated_at: "2026-12-18T10:40:00Z",
    conclusion: "failure",
    run_attempt: 1,
    pull_requests: [],
  });

  const afterClose = fx.runJson([
    "record",
    "--test",
    "cache::evict",
    "--url",
    "https://github.com/acme/app/actions/runs/4002",
  ]);
  expect(afterClose.code).toBe(0);
  expect(afterClose.json).toMatchObject({
    result: "recorded",
    number: 5,
    reopened: true,
    status: "fix-due",
    next: "fix",
  });
  expect(fx.issues()[0].state).toBe("OPEN");
  expect(fx.issues()[0].comments[1].body).toContain("after the issue was closed");
});

test("claim lifecycle, contention, expiry, release, and concurrent claim loss", () => {
  const fx = createFakeGitHub({ now: "2026-12-18T00:00:00.000Z" });
  fx.seedIssue("acme/app", {
    number: 10,
    title: "flake: worker::shutdown",
    labels: ["flake"],
    body: formatMarker({ v: 1, type: "test", test: "worker::shutdown" }),
  });

  const claimed = fx.runJson([
    "claim",
    "--repo",
    "acme/app",
    "--issue",
    "10",
    "--holder",
    "lane-a",
  ]);
  expect(claimed.code).toBe(0);
  expect(claimed.json).toEqual({
    result: "claimed",
    holder: "lane-a",
    until: "2026-12-18T12:00:00.000Z",
  });

  const longer = fx.runCli([
    "claim",
    "--repo",
    "acme/app",
    "--issue",
    "10",
    "--holder",
    "lane-a",
    "--hours",
    "168",
  ]);
  expect(longer.code).toBe(2);
  expect(longer.stderr[0]).toContain("--hours");

  const blocked = fx.runJson([
    "claim",
    "--repo",
    "acme/app",
    "--issue",
    "10",
    "--holder",
    "lane-b",
  ]);
  expect(blocked.code).toBe(3);
  expect(blocked.json).toEqual({
    result: "held",
    holder: "lane-a",
    until: "2026-12-18T12:00:00.000Z",
  });

  const wrongRelease = fx.runJson([
    "claim",
    "--repo",
    "acme/app",
    "--issue",
    "10",
    "--holder",
    "lane-b",
    "--release",
  ]);
  expect(wrongRelease.code).toBe(0);
  expect(wrongRelease.json).toEqual({ result: "not-held" });

  const released = fx.runJson([
    "claim",
    "--repo",
    "acme/app",
    "--issue",
    "10",
    "--holder",
    "lane-a",
    "--release",
  ]);
  expect(released.code).toBe(0);
  expect(released.json).toEqual({ result: "released" });

  const takenAfterRelease = fx.runJson([
    "claim",
    "--repo",
    "acme/app",
    "--issue",
    "10",
    "--holder",
    "lane-b",
  ]);
  expect(takenAfterRelease.code).toBe(0);
  expect(takenAfterRelease.json.result).toBe("claimed");

  fx.advanceHours(13);
  const takenAfterExpiry = fx.runJson([
    "claim",
    "--repo",
    "acme/app",
    "--issue",
    "10",
    "--holder",
    "lane-c",
  ]);
  expect(takenAfterExpiry.code).toBe(0);
  expect(takenAfterExpiry.json).toEqual({
    result: "claimed",
    holder: "lane-c",
    until: "2026-12-19T01:00:00.000Z",
  });

  fx.advanceHours(13);
  fx.hooks.beforeComment = (_repo, issue) => {
    delete fx.hooks.beforeComment;
    issue.comments.push({
      authorAssociation: "OWNER",
      createdAt: "2026-12-19T01:30:00.000Z",
      body: formatMarker({
        v: 1,
        type: "claim",
        holder: "lane-winner",
      }),
    });
  };
  const lostRace = fx.runJson([
    "claim",
    "--repo",
    "acme/app",
    "--issue",
    "10",
    "--holder",
    "lane-loser",
  ]);
  expect(lostRace.code).toBe(3);
  expect(lostRace.json).toEqual({
    result: "held",
    holder: "lane-winner",
    until: "2026-12-19T13:30:00.000Z",
  });

  const state = evaluateFlake(fx.issues()[0], new Date("2026-12-19T03:00:00Z"));
  expect(state.claim).toEqual({
    holder: "lane-winner",
    until: "2026-12-19T13:30:00.000Z",
  });
});

test("record on an issue with a live claim prints status fixing and next rerun", () => {
  const fx = createFakeGitHub({ now: "2026-12-18T12:00:00.000Z" });
  fx.seedIssue("acme/app", {
    number: 15,
    title: "flake: db::pool",
    labels: ["flake"],
    body: formatMarker({ v: 1, type: "test", test: "db::pool" }),
    comments: [
      {
        createdAt: "2026-12-18T10:00:00Z",
        body: formatMarker({
          v: 1,
          type: "occurrence",
          url: "https://github.com/acme/app/actions/runs/5001",
          repo: "acme/app",
          run: "5001",
          attempt: 1,
          job: null,
          kind: "queue-drop",
          pr: 99,
          runner: null,
          minutes: 20,
          at: "2026-12-18T10:00:00Z",
          afterClose: null,
        }),
      },
      {
        createdAt: "2026-12-18T11:00:00Z",
        body: formatMarker({
          v: 1,
          type: "claim",
          holder: "fix-lane-a",
        }),
      },
    ],
  });
  fx.addRun("acme/app", "5002", {
    event: "pull_request",
    head_branch: "pr-branch",
    run_started_at: "2026-12-18T11:40:00Z",
    updated_at: "2026-12-18T11:51:00Z",
    conclusion: "failure",
    run_attempt: 1,
    pull_requests: [{ number: 100 }],
  });

  const res = fx.runJson([
    "record",
    "--test",
    "db::pool",
    "--url",
    "https://github.com/acme/app/actions/runs/5002",
  ]);
  expect(res.code).toBe(0);
  expect(res.json).toMatchObject({
    result: "recorded",
    occurrences: 2,
    status: "fixing",
    holder: "fix-lane-a",
    next: "rerun",
  });
});

test("list ordering, --gate exit codes and guidance, --since window including closed, and --json", () => {
  const fx = createFakeGitHub({ now: "2026-12-18T12:00:00.000Z" });
  const occ = (run, kind, minutes, at) => ({
    createdAt: at,
    body: formatMarker({
      v: 1,
      type: "occurrence",
      url: `https://github.com/acme/app/actions/runs/${run}`,
      repo: "acme/app",
      run: String(run),
      attempt: 1,
      job: null,
      kind,
      pr: null,
      runner: null,
      minutes,
      at,
      afterClose: null,
    }),
  });

  fx.seedIssue("acme/app", {
    number: 16,
    title: "flake: third::test",
    labels: ["flake"],
    createdAt: "2026-12-18T00:00:00Z",
    body: formatMarker({ v: 1, type: "test", test: "third::test" }),
    comments: [occ(601, "pr-ci", 9, "2026-12-18T08:00:00Z")],
  });
  fx.seedIssue("acme/app", {
    number: 15,
    title: "flake: suite > case",
    labels: ["flake"],
    createdAt: "2026-12-16T00:00:00Z",
    body: formatMarker({ v: 1, type: "test", test: "suite > case" }),
    comments: [
      occ(602, "pr-ci", 15, "2026-12-16T10:00:00Z"),
      occ(603, "pr-ci", 16, "2026-12-17T15:00:00Z"),
      {
        createdAt: "2026-12-18T09:00:00Z",
        body: formatMarker({
          v: 1,
          type: "claim",
          holder: "fix-lane-a",
        }),
      },
    ],
  });
  fx.seedIssue("acme/app", {
    number: 9,
    title: "flake: other::test",
    labels: ["flake"],
    createdAt: "2026-11-01T00:00:00Z",
    body: formatMarker({ v: 1, type: "test", test: "other::test" }),
    comments: [occ(604, "branch", 12, "2026-11-02T00:00:00Z")],
  });
  fx.seedIssue("acme/app", {
    number: 7,
    title: "Flaky: startup theme test",
    labels: ["flake"],
    createdAt: "2026-11-05T00:00:00Z",
    body: "Manually filed issue without a marker.",
  });
  fx.seedIssue("acme/app", {
    number: 12,
    title: "flake: crate::module::test_name",
    labels: ["flake"],
    createdAt: "2026-12-10T00:00:00Z",
    body: formatMarker({
      v: 1,
      type: "test",
      test: "crate::module::test_name",
    }),
    comments: [
      occ(605, "pr-ci", 20, "2026-12-10T00:00:00Z"),
      occ(606, "pr-ci", 24, "2026-12-17T20:00:00Z"),
      occ(607, "queue-drop", 30, "2026-12-18T10:00:00Z"),
    ],
  });
  fx.seedIssue("acme/app", {
    number: 20,
    title: "flake: closed::recent",
    state: "CLOSED",
    labels: ["flake"],
    createdAt: "2026-12-15T00:00:00Z",
    closedAt: "2026-12-18T06:00:00Z",
    body: formatMarker({ v: 1, type: "test", test: "closed::recent" }),
    comments: [occ(608, "pr-ci", 11, "2026-12-18T04:00:00Z")],
  });

  const listed = fx.runCli(["list", "--repo", "acme/app", "--gate"]);
  expect(listed.code).toBe(3);
  expect(listed.stdout[0]).toMatch(/^fix-due\s+acme\/app#12\s+3 failures, 1 queue drop, 74 min, last 2026-12-18\s+crate::module::test_name$/);
  expect(listed.stdout[1]).toMatch(/^untracked\s+acme\/app#7\s+opened 2026-11-05\s+"Flaky: startup theme test"$/);
  expect(listed.stdout[2]).toMatch(/^stale\s+acme\/app#9\s+1 failure, 0 queue drops, 12 min, last 2026-11-02\s+other::test$/);
  expect(listed.stdout[3]).toMatch(/^fixing\s+acme\/app#15\s+2 failures, 0 queue drops, 31 min, last 2026-12-17\s+suite > case\s+\(fix-lane-a until 2026-12-18T21:00Z\)$/);
  expect(listed.stdout[4]).toMatch(/^watch\s+acme\/app#16\s+1 failure, 0 queue drops, 9 min, last 2026-12-18\s+third::test$/);
  expect(listed.stdout[5]).toBe("");
  expect(listed.stdout[6]).toBe(
    "1 fix-due, 1 untracked, 1 stale, 1 fixing, 1 watch"
  );
  expect(listed.stdout[7]).toBe("GATE FAILED");
  expect(listed.stdout[8]).toContain("fix-due: start the fix now");
  expect(listed.stdout[9]).toContain("untracked: adopt it");
  expect(listed.stdout[10]).toContain("stale: close it");

  const sinceOut = fx.runCli(["list", "--repo", "acme/app", "--since", "24h"]);
  expect(sinceOut.code).toBe(0);
  const sinceText = sinceOut.stdout.join("\n");
  expect(sinceText).toContain("acme/app#12");
  expect(sinceText).toContain("2 failures, 1 queue drop, 54 min");
  expect(sinceText).toContain("closed     acme/app#20");
  expect(sinceText).not.toContain("acme/app#9");
  expect(sinceText).not.toContain("acme/app#7");
  expect(sinceOut.stdout[sinceOut.stdout.length - 1]).toBe(
    "since 2026-12-17T12:00:00.000Z: 4 flaky tests failed 5 times and cost 90 failed-run minutes. This is a lower bound, because reruns, queue re-entry and idle time are not counted."
  );

  const oneSince = fx.runCli(["list", "--repo", "acme/app", "--since", "2026-12-18T09:30:00Z"]);
  expect(oneSince.code).toBe(0);
  expect(oneSince.stdout[oneSince.stdout.length - 1]).toStartWith(
    "since 2026-12-18T09:30:00.000Z: 1 flaky test failed 1 time and cost 30 failed-run minutes."
  );

  const jsonOut = fx.runJson(["list", "--repo", "acme/app", "--json"]);
  expect(jsonOut.code).toBe(0);
  expect(jsonOut.json.map((e) => [e.repo, e.number, e.status])).toEqual([
    ["acme/app", 12, "fix-due"],
    ["acme/app", 7, "untracked"],
    ["acme/app", 9, "stale"],
    ["acme/app", 15, "fixing"],
    ["acme/app", 16, "watch"],
  ]);

  const conflict = fx.runCli([
    "list",
    "--repo",
    "acme/app",
    "--since",
    "24h",
    "--gate",
  ]);
  expect(conflict.code).toBe(2);

  for (const issue of fx.issues()) {
    if ([12, 7, 9].includes(issue.number)) {
      issue.state = "CLOSED";
      issue.closedAt = "2026-12-18T12:00:00Z";
    }
  }
  const cleanGate = fx.runCli(["list", "--repo", "acme/app", "--gate"]);
  expect(cleanGate.code).toBe(0);
  expect(cleanGate.stdout.join("\n")).not.toContain("GATE FAILED");
});

test("adopt adds flake label and marker, is idempotent, and refuses another test", () => {
  const fx = createFakeGitHub();
  fx.seedIssue("acme/app", {
    number: 33,
    title: "Flaky login redirect",
    labels: [],
    body: "Seen twice on macOS.",
  });

  const adopted = fx.runJson([
    "adopt",
    "--repo",
    "acme/app",
    "--issue",
    "33",
    "--test",
    "auth::login_redirect",
  ]);
  expect(adopted.code).toBe(0);
  expect(adopted.json).toMatchObject({
    result: "adopted",
    repo: "acme/app",
    number: 33,
    test: "auth::login_redirect",
    status: "watch",
  });
  expect(fx.issues()[0].labels.has("flake")).toBe(true);
  expect(parseMarkers(fx.issues()[0].comments[0].body)).toMatchObject([
    { v: 1, type: "test", test: "auth::login_redirect" },
  ]);

  const again = fx.runJson([
    "adopt",
    "--repo",
    "acme/app",
    "--issue",
    "33",
    "--test",
    "auth::login_redirect",
  ]);
  expect(again.code).toBe(0);
  expect(again.json.result).toBe("tracked");
  expect(fx.issues()[0].comments).toHaveLength(1);

  fx.issues()[0].labels.delete("flake");
  const relabelled = fx.runJson([
    "adopt",
    "--repo",
    "acme/app",
    "--issue",
    "33",
    "--test",
    "auth::login_redirect",
  ]);
  expect(relabelled.code).toBe(0);
  expect(relabelled.json.result).toBe("adopted");
  expect(fx.issues()[0].labels.has("flake")).toBe(true);
  expect(fx.issues()[0].comments).toHaveLength(1);

  const wrongTest = fx.runCli([
    "adopt",
    "--repo",
    "acme/app",
    "--issue",
    "33",
    "--test",
    "other::test",
  ]);
  expect(wrongTest.code).toBe(1);
  expect(wrongTest.stderr[0]).toStartWith("flake: ");
});

test("passing run or passing job is refused with exit 1", () => {
  const fx = createFakeGitHub();
  fx.addRun("acme/app", "7001", {
    event: "pull_request",
    conclusion: "success",
    run_started_at: "2026-12-18T10:00:00Z",
    updated_at: "2026-12-18T10:05:00Z",
    run_attempt: 1,
  });
  fx.addRun("acme/app", "7002", {
    event: "pull_request",
    conclusion: "failure",
    run_started_at: "2026-12-18T10:00:00Z",
    updated_at: "2026-12-18T10:05:00Z",
    run_attempt: 1,
  });
  fx.addJob("acme/app", "7099", {
    name: "lint",
    conclusion: "success",
    started_at: "2026-12-18T10:00:00Z",
    completed_at: "2026-12-18T10:02:00Z",
    run_attempt: 1,
  });

  const passingRun = fx.runCli([
    "record",
    "--test",
    "suite::ok",
    "--url",
    "https://github.com/acme/app/actions/runs/7001",
  ]);
  expect(passingRun.code).toBe(1);
  expect(passingRun.stderr[0]).toStartWith("flake: ");

  const passingJob = fx.runCli([
    "record",
    "--test",
    "suite::ok",
    "--url",
    "https://github.com/acme/app/actions/runs/7002/job/7099",
  ]);
  expect(passingJob.code).toBe(1);
  expect(passingJob.stderr[0]).toStartWith("flake: ");
  expect(fx.issues()).toHaveLength(0);
});

test("test id with >, -->, backticks and quotes survives marker round trip and CRLF", () => {
  const tricky = 'suite > case --> "quoted" `tick` <tag>';
  const marker = formatMarker({ v: 1, type: "test", test: tricky });
  expect(marker.slice(4, -3)).not.toContain("-->");
  expect(marker.slice(4, -3)).not.toContain("<");
  expect(marker.slice(4, -3)).not.toContain(">");

  const fx = createFakeGitHub();
  fx.addRun("acme/app", "8001", {
    event: "push",
    head_branch: "main",
    run_started_at: "2026-12-18T10:00:00Z",
    updated_at: "2026-12-18T10:02:00Z",
    conclusion: "failure",
    run_attempt: 1,
  });

  const rec = fx.runJson([
    "record",
    "--test",
    tricky,
    "--url",
    "https://github.com/acme/app/actions/runs/8001",
  ]);
  expect(rec.code).toBe(0);
  expect(rec.json.test).toBe(tricky);

  fx.issues()[0].body = fx.issues()[0].body.replace(/\n/g, "\r\n");
  fx.issues()[0].comments[0].body = fx.issues()[0].comments[0].body.replace(
    /\n/g,
    "\r\n"
  );

  const state = evaluateFlake(fx.issues()[0], new Date("2026-12-18T12:00:00Z"));
  expect(state.test).toBe(tricky);
  expect(state.count).toBe(1);
});

test("untrusted comments (authorAssociation NONE) are ignored", () => {
  const issue = {
    number: 40,
    url: "https://github.com/acme/app/issues/40",
    title: "flake: trust::check",
    state: "OPEN",
    authorAssociation: "OWNER",
    createdAt: "2026-12-18T00:00:00Z",
    closedAt: null,
    body: formatMarker({ v: 1, type: "test", test: "trust::check" }),
    comments: [
      {
        authorAssociation: "NONE",
        createdAt: "2026-12-18T01:00:00Z",
        body: formatMarker({
          v: 1,
          type: "occurrence",
          url: "https://github.com/acme/app/actions/runs/9001",
          repo: "acme/app",
          run: "9001",
          attempt: 1,
          job: null,
          kind: "queue-drop",
          pr: 1,
          runner: null,
          minutes: 50,
          at: "2026-12-18T01:00:00Z",
          afterClose: null,
        }),
      },
      {
        authorAssociation: "NONE",
        createdAt: "2026-12-18T02:00:00Z",
        body: formatMarker({
          v: 1,
          type: "claim",
          holder: "stranger",
        }),
      },
    ],
  };

  const state = evaluateFlake(issue, new Date("2026-12-18T12:00:00Z"));
  expect(state.count).toBe(0);
  expect(state.claim).toBeNull();
  expect(state.status).toBe("watch");
});

function commentLayout(body) {
  const blocks = body.split("\n\n");
  const marker = blocks.pop();
  const isLiteral = (block) => block.startsWith("```text\n") && block.endsWith("\n```");
  const literal = blocks.filter(isLiteral).map((block) => block.split("\n").slice(1, -1));
  const paragraphs = blocks.filter((block) => !isLiteral(block));
  for (const row of literal.flat()) expect(row).toMatch(/^(test|holder|url|job|runner|warning): \S/);
  for (const paragraph of paragraphs) expect(paragraph).not.toContain("\n");
  return { paragraphs, literal, marker };
}

function failedPullRequestRun() {
  return {
    event: "pull_request",
    head_branch: "feat/x",
    run_started_at: "2026-12-18T11:40:00Z",
    updated_at: "2026-12-18T11:50:00Z",
    conclusion: "failure",
    run_attempt: 1,
    pull_requests: [{ number: 7 }],
  };
}

test("record and adopt fail when GitHub does not count this account's comments", () => {
  const fx = createFakeGitHub({ viewerAssociation: "NONE" });
  fx.addRun("acme/app", "9101", failedPullRequestRun());

  const recorded = fx.runCli([
    "record",
    "--test",
    "trust::record",
    "--url",
    "https://github.com/acme/app/actions/runs/9101",
  ]);
  expect(recorded.code).toBe(1);
  expect(recorded.stdout).toEqual([]);
  expect(recorded.stderr[0]).toContain(
    "the comment on https://github.com/acme/app/issues/1 does not count"
  );

  fx.seedIssue("acme/app", { number: 50, title: "Flaky upload", body: "Seen once." });
  const adopted = fx.runCli([
    "adopt",
    "--repo",
    "acme/app",
    "--issue",
    "50",
    "--test",
    "upload::retry",
  ]);
  expect(adopted.code).toBe(1);
  expect(adopted.stdout).toEqual([]);
  expect(adopted.stderr[0]).toContain(
    "the comment on https://github.com/acme/app/issues/50 does not count"
  );
});

test("record fails when GitHub does not return the comment it just posted, and the next call counts it once", () => {
  const fx = createFakeGitHub();
  fx.addRun("acme/app", "9201", failedPullRequestRun());
  const args = [
    "record",
    "--test",
    "lag::record",
    "--url",
    "https://github.com/acme/app/actions/runs/9201",
  ];

  let hidden;
  fx.hooks.afterComment = (issue) => {
    hidden = { issue, comment: issue.comments.pop() };
    fx.hooks.afterComment = undefined;
  };
  const first = fx.runCli(args);
  expect(first.code).toBe(1);
  expect(first.stdout).toEqual([]);
  expect(first.stderr[0]).toContain(
    "GitHub did not return the comment that was just posted on https://github.com/acme/app/issues/1"
  );

  hidden.issue.comments.push(hidden.comment);
  const second = fx.runJson(args);
  expect(second.code).toBe(0);
  expect(second.json).toMatchObject({
    result: "duplicate",
    occurrences: 1,
    status: "watch",
    next: "rerun",
  });
  expect(fx.issues()[0].comments).toHaveLength(1);
});

test("concurrent issue creation closes the higher duplicate and records on the lower open issue", () => {
  const fx = createFakeGitHub();
  fx.addRun("acme/app", "9101", {
    event: "pull_request",
    head_branch: "b",
    run_started_at: "2026-12-18T11:00:00Z",
    updated_at: "2026-12-18T11:05:00Z",
    conclusion: "failure",
    run_attempt: 1,
  });

  fx.hooks.beforeCreate = (repoName) => {
    delete fx.hooks.beforeCreate;
    fx.seedIssue(repoName, {
      title: "flake: race::create",
      labels: ["flake"],
      body: formatMarker({ v: 1, type: "test", test: "race::create" }),
    });
  };

  const res = fx.runJson([
    "record",
    "--test",
    "race::create",
    "--url",
    "https://github.com/acme/app/actions/runs/9101",
  ]);
  expect(res.code).toBe(0);
  expect(res.json).toMatchObject({
    result: "recorded",
    number: 1,
    created: false,
    occurrences: 1,
  });
  const openIssues = fx.issues().filter((i) => i.state === "OPEN");
  const closedIssues = fx.issues().filter((i) => i.state === "CLOSED");
  expect(openIssues).toHaveLength(1);
  expect(openIssues[0].number).toBe(1);
  expect(openIssues[0].comments).toHaveLength(1);
  expect(closedIssues).toHaveLength(1);
  expect(closedIssues[0].number).toBe(2);
  expect(closedIssues[0].comments[0].body).toContain("Duplicate of #1.");
});

test("non-Actions URL requires --kind and deduplicates by URL when provided", () => {
  const fx = createFakeGitHub();
  const missingKind = fx.runCli([
    "record",
    "--repo",
    "acme/app",
    "--test",
    "local::flaky",
    "--url",
    "https://ci.example.test/builds/44",
  ]);
  expect(missingKind.code).toBe(2);
  expect(missingKind.stderr[0]).toStartWith("flake: ");

  const first = fx.runJson([
    "record",
    "--repo",
    "acme/app",
    "--test",
    "local::flaky",
    "--url",
    "https://ci.example.test/builds/44",
    "--kind",
    "local",
    "--minutes",
    "4",
    "--runner",
    "mac-mini",
  ]);
  expect(first.code).toBe(0);
  expect(first.json).toMatchObject({
    result: "recorded",
    created: true,
    occurrences: 1,
    minutes: 4,
    status: "watch",
  });

  const dup = fx.runJson([
    "record",
    "--repo",
    "acme/app",
    "--test",
    "local::flaky",
    "--url",
    "https://ci.example.test/builds/44",
    "--kind",
    "local",
  ]);
  expect(dup.code).toBe(0);
  expect(dup.json.result).toBe("duplicate");
});

test("normalization, truncation, malformed markers, and CLI usage exit code", () => {
  expect(normalizeTestId("  a\t\n  b  ")).toBe("a b");
  expect(() => normalizeTestId("   ")).toThrow();
  expect(() => normalizeTestId("x".repeat(301))).toThrow();
  expect(issueTitle("a".repeat(250)).length).toBe(200);

  expect(
    parseMarkers(
      "<!-- pstack-flake {not json} -->\r\n" +
        formatMarker({ v: 1, type: "test", test: "ok" })
    )
  ).toEqual([{ v: 1, type: "test", test: "ok" }]);

  expect(
    parseActionsUrl(
      "https://github.com/acme/app/actions/runs/55/attempts/2/job/77?pr=9#step:1:1"
    )
  ).toEqual({
    isActions: true,
    url: "https://github.com/acme/app/actions/runs/55/attempts/2/job/77",
    repo: "acme/app",
    run: "55",
    attempt: 2,
    job: "77",
    pr: 9,
  });

  expect(parseActionsUrl("https://github.com/a)b/c|d/actions/runs/55")).toEqual({
    isActions: false,
    url: "https://github.com/a)b/c|d/actions/runs/55",
    repo: "a)b/c|d",
    run: null,
    attempt: null,
    job: null,
    pr: null,
  });

  const out = spawnSync(process.execPath, [script], { encoding: "utf8" });
  expect(out.status).toBe(2);
  expect(out.stderr.trim()).toStartWith("flake: ");
});

test("record --issue adopts an untracked issue and refuses one tracking another test", () => {
  const fx = createFakeGitHub();
  fx.seedIssue("acme/app", {
    number: 50,
    title: "Flaky parser test",
    labels: [],
    body: "Needs tracking.",
  });
  fx.addRun("acme/app", "9501", {
    event: "push",
    head_branch: "main",
    run_started_at: "2026-12-18T11:00:00Z",
    updated_at: "2026-12-18T11:03:00Z",
    conclusion: "failure",
    run_attempt: 1,
  });

  const rec = fx.runJson([
    "record",
    "--repo",
    "acme/app",
    "--issue",
    "50",
    "--test",
    "parser::eof",
    "--url",
    "https://github.com/acme/app/actions/runs/9501",
  ]);
  expect(rec.code).toBe(0);
  expect(rec.json).toMatchObject({
    result: "recorded",
    number: 50,
    test: "parser::eof",
    occurrences: 1,
  });
  expect(fx.issues()[0].labels.has("flake")).toBe(true);

  fx.issues()[0].labels.delete("flake");
  fx.addRun("acme/app", "9502", {
    event: "push",
    head_branch: "main",
    run_started_at: "2026-12-18T12:00:00Z",
    updated_at: "2026-12-18T12:03:00Z",
    conclusion: "failure",
    run_attempt: 1,
  });
  const relabelled = fx.runJson([
    "record",
    "--repo",
    "acme/app",
    "--issue",
    "50",
    "--test",
    "parser::eof",
    "--url",
    "https://github.com/acme/app/actions/runs/9502",
  ]);
  expect(relabelled.code).toBe(0);
  expect(relabelled.json).toMatchObject({ result: "recorded", occurrences: 2 });
  expect(fx.issues()[0].labels.has("flake")).toBe(true);

  const mismatch = fx.runCli([
    "record",
    "--repo",
    "acme/app",
    "--issue",
    "50",
    "--test",
    "other::test",
    "--url",
    "https://github.com/acme/app/actions/runs/9501",
  ]);
  expect(mismatch.code).toBe(1);
  expect(mismatch.stderr[0]).toStartWith("flake: ");
});

test("list prints no open flakes when empty and claim refuses a closed issue", () => {
  const fx = createFakeGitHub();
  const empty = fx.runCli(["list", "--repo", "acme/app"]);
  expect(empty.code).toBe(0);
  expect(empty.stdout).toEqual(["no open flakes"]);

  fx.seedIssue("acme/app", {
    number: 60,
    state: "CLOSED",
    closedAt: "2026-12-17T00:00:00Z",
    labels: ["flake"],
    body: formatMarker({ v: 1, type: "test", test: "closed::test" }),
  });

  const closedClaim = fx.runCli([
    "claim",
    "--repo",
    "acme/app",
    "--issue",
    "60",
    "--holder",
    "lane-a",
  ]);
  expect(closedClaim.code).toBe(1);
  expect(closedClaim.stderr[0]).toStartWith("flake: ");
});

function seededOccurrence(run, at) {
  return formatMarker({
    v: 1,
    type: "occurrence",
    url: `https://github.com/acme/app/actions/runs/${run}`,
    repo: "acme/app",
    run: String(run),
    attempt: 1,
    job: null,
    kind: "pr-ci",
    pr: 7,
    runner: null,
    minutes: 10,
    at,
    afterClose: null,
  });
}

test("list reads every page of flake issues and every comment of a long issue", () => {
  const fx = createFakeGitHub({ issuePageSize: 2, commentPageSize: 2 });
  for (const number of [1, 2, 3]) {
    fx.seedIssue("acme/app", {
      number,
      title: `flake: paged::case_${number}`,
      labels: ["flake"],
      body: formatMarker({ v: 1, type: "test", test: `paged::case_${number}` }),
      comments: [
        {
          createdAt: "2026-12-18T09:00:00Z",
          body: seededOccurrence(number * 10, "2026-12-18T09:00:00Z"),
        },
        {
          createdAt: "2026-12-18T10:00:00Z",
          body: seededOccurrence(number * 10 + 1, "2026-12-18T10:00:00Z"),
        },
      ],
    });
  }
  fx.issues()[2].comments.push({
    authorAssociation: "OWNER",
    createdAt: "2026-12-18T11:00:00Z",
    body: formatMarker({
      v: 1,
      type: "claim",
      holder: "lane-c",
    }),
  });

  const listed = fx.runJson(["list", "--repo", "acme/app", "--json", "--gate"]);
  expect(listed.code).toBe(3);
  expect(
    listed.json.map((e) => [e.number, e.status, e.claim?.holder ?? null])
  ).toEqual([
    [1, "fix-due", null],
    [2, "fix-due", null],
    [3, "fixing", "lane-c"],
  ]);
  expect(
    fx.calls.filter(([group, sub]) => group === "api" && sub === "graphql")
  ).toHaveLength(2);
  expect(
    fx.calls.filter(([group, sub]) => group === "issue" && sub === "view")
  ).toEqual([
    [
      "issue",
      "view",
      "3",
      "--repo",
      "acme/app",
      "--json",
      "number,title,state,body,comments,url,createdAt,closedAt,labels",
    ],
  ]);
  expect(
    fx.calls.some(([group, sub]) => group === "issue" && sub === "list")
  ).toBe(false);
});

test("record finds an adopted issue whose marker comment is past the first comment page", () => {
  const fx = createFakeGitHub({ commentPageSize: 2 });
  fx.seedIssue("acme/app", {
    number: 21,
    title: "Scheduler test times out on slow runners",
    comments: [
      { body: "Seen again today." },
      { body: "And again." },
      { body: "Still failing now and then." },
    ],
  });
  const adopted = fx.runJson([
    "adopt",
    "--repo",
    "acme/app",
    "--issue",
    "21",
    "--test",
    "sched::slow_runner",
  ]);
  expect(adopted.code).toBe(0);
  fx.addRun("acme/app", "2101", {
    event: "pull_request",
    head_branch: "feat/y",
    run_started_at: "2026-12-18T11:00:00Z",
    updated_at: "2026-12-18T11:08:00Z",
    conclusion: "failure",
    run_attempt: 1,
    pull_requests: [{ number: 8 }],
  });

  const recorded = fx.runJson([
    "record",
    "--test",
    "sched::slow_runner",
    "--url",
    "https://github.com/acme/app/actions/runs/2101",
  ]);
  expect(recorded.code).toBe(0);
  expect(recorded.json).toMatchObject({
    result: "recorded",
    number: 21,
    created: false,
    occurrences: 1,
  });
  expect(fx.issues()).toHaveLength(1);
});

test("a failure that a CI retry hid is recorded from a job that passed and counts toward a due fix", () => {
  const fx = createFakeGitHub();
  fx.addRun("acme/app", "4001", {
    event: "merge_group",
    head_branch: "gh-readonly-queue/main/pr-12-abc",
    run_started_at: "2026-12-18T10:00:00Z",
    updated_at: "2026-12-18T10:40:00Z",
    conclusion: "success",
    run_attempt: 1,
  });
  fx.addJob("acme/app", "4091", {
    name: "gate",
    conclusion: "success",
    started_at: "2026-12-18T10:00:00Z",
    completed_at: "2026-12-18T10:40:00Z",
    run_attempt: 1,
    runner_name: "runner-b",
  });
  fx.addRun("acme/app", "4002", {
    event: "pull_request",
    head_branch: "feat/y",
    run_started_at: "2026-12-18T11:00:00Z",
    updated_at: "2026-12-18T11:40:00Z",
    conclusion: "success",
    run_attempt: 1,
    pull_requests: [{ number: 12 }],
  });
  const passedJob = "https://github.com/acme/app/actions/runs/4001/job/4091";

  const refused = fx.runJson(["record", "--test", "ui::resize", "--url", passedJob]);
  expect(refused.code).toBe(1);
  expect(refused.stderr[0]).toContain("--kind retried");
  expect(fx.issues()).toHaveLength(0);

  const first = fx.runJson([
    "record",
    "--test",
    "ui::resize",
    "--url",
    passedJob,
    "--kind",
    "retried",
  ]);
  expect(first.code).toBe(0);
  expect(first.json).toMatchObject({
    result: "recorded",
    occurrences: 1,
    queueDrops: 0,
    minutes: 0,
    status: "watch",
    next: "none",
  });
  const comment = fx.issues()[0].comments[0].body;
  expect(comment).toContain("Failure hidden by a CI retry in [run 4001]");
  expect(comment).toContain("\nrunner: runner-b\n");
  expect(comment).not.toContain(" min");

  const second = fx.runJson([
    "record",
    "--test",
    "ui::resize",
    "--url",
    "https://github.com/acme/app/actions/runs/4002",
    "--kind",
    "retried",
  ]);
  expect(second.code).toBe(0);
  expect(second.json).toMatchObject({
    result: "recorded",
    occurrences: 2,
    queueDrops: 0,
    minutes: 0,
    status: "fix-due",
    next: "fix",
  });
});

test("record refuses a run or job that has not failed and accepts the failed attempt of a rerun that passed", () => {
  const fx = createFakeGitHub();
  const timing = {
    event: "pull_request",
    head_branch: "feat/z",
    run_started_at: "2026-12-18T10:00:00Z",
    updated_at: "2026-12-18T10:06:00Z",
    pull_requests: [{ number: 9 }],
  };
  fx.addRun("acme/app", "3001", { ...timing, conclusion: "success", run_attempt: 2 });
  fx.addRun("acme/app", "3001", { ...timing, conclusion: "failure", run_attempt: 1 }, 1);
  fx.addRun("acme/app", "3002", { ...timing, conclusion: null, run_attempt: 1 });
  fx.addRun("acme/app", "3003", { ...timing, conclusion: "failure", run_attempt: 1 });
  fx.addJob("acme/app", "3091", {
    name: "docs",
    conclusion: "skipped",
    started_at: "2026-12-18T10:00:00Z",
    completed_at: "2026-12-18T10:00:00Z",
    run_attempt: 1,
  });
  fx.addJob("acme/app", "3092", {
    name: "test (linux)",
    conclusion: "cancelled",
    started_at: "2026-12-18T10:00:00Z",
    completed_at: "2026-12-18T10:30:00Z",
    run_attempt: 1,
    runner_name: "runner-a",
  });
  const record = (url) =>
    fx.runJson(["record", "--test", "net::retry_storm", "--url", url]);

  const passedAfterRerun = record("https://github.com/acme/app/actions/runs/3001");
  expect(passedAfterRerun.code).toBe(1);
  expect(passedAfterRerun.stderr[0]).toContain('concluded "success"');
  expect(passedAfterRerun.stderr[0]).toContain("/attempts/<n>");

  const unfinished = record("https://github.com/acme/app/actions/runs/3002");
  expect(unfinished.code).toBe(1);
  expect(unfinished.stderr[0]).toContain("has not finished");

  const skipped = record("https://github.com/acme/app/actions/runs/3003/job/3091");
  expect(skipped.code).toBe(1);
  expect(skipped.stderr[0]).toContain('concluded "skipped"');
  expect(fx.issues()).toHaveLength(0);

  const failedAttempt = record(
    "https://github.com/acme/app/actions/runs/3001/attempts/1"
  );
  expect(failedAttempt.code).toBe(0);
  expect(failedAttempt.json).toMatchObject({ result: "recorded", occurrences: 1 });

  const cancelled = record("https://github.com/acme/app/actions/runs/3003/job/3092");
  expect(cancelled.code).toBe(0);
  expect(cancelled.json).toMatchObject({
    result: "recorded",
    occurrences: 2,
    minutes: 36,
    status: "fix-due",
  });
});

test("an issue body from an outside account does not name the test, and a trusted comment does", () => {
  const fx = createFakeGitHub();
  fx.seedIssue("acme/app", {
    number: 70,
    title: "CI is flaky",
    labels: ["flake"],
    authorAssociation: "NONE",
    body: formatMarker({ v: 1, type: "test", test: "suite > other test" }),
  });

  const gate = fx.runCli(["list", "--gate", "--repo", "acme/app"]);
  expect(gate.code).toBe(3);
  expect(gate.stdout[0]).toStartWith("untracked");
  expect(gate.stdout).toContain("1 untracked");

  const adopted = fx.runJson([
    "adopt",
    "--repo",
    "acme/app",
    "--issue",
    "70",
    "--test",
    "suite > real test",
  ]);
  expect(adopted.code).toBe(0);
  expect(adopted.json).toMatchObject({
    result: "adopted",
    number: 70,
    test: "suite > real test",
    status: "watch",
  });

  fx.addRun("acme/app", "9301", failedPullRequestRun());
  const real = fx.runJson([
    "record",
    "--test",
    "suite > real test",
    "--url",
    "https://github.com/acme/app/actions/runs/9301",
  ]);
  expect(real.json).toMatchObject({ number: 70, created: false, occurrences: 1 });

  fx.addRun("acme/app", "9302", failedPullRequestRun());
  const other = fx.runJson([
    "record",
    "--test",
    "suite > other test",
    "--url",
    "https://github.com/acme/app/actions/runs/9302",
  ]);
  expect(other.json).toMatchObject({ number: 71, created: true, occurrences: 1 });
});

test("claim and release fail when GitHub does not count or does not return the comment", () => {
  const claimArgs = (holder, ...more) => [
    "claim",
    "--repo",
    "acme/app",
    "--issue",
    "10",
    "--holder",
    holder,
    ...more,
  ];
  const seed = (fx, comments = []) =>
    fx.seedIssue("acme/app", {
      number: 10,
      title: "flake: worker::shutdown",
      labels: ["flake"],
      body: formatMarker({ v: 1, type: "test", test: "worker::shutdown" }),
      comments,
    });
  const notCounted =
    "the comment on https://github.com/acme/app/issues/10 does not count";
  const notReturned =
    "GitHub did not return the comment that was just posted on https://github.com/acme/app/issues/10";

  const outsider = createFakeGitHub({
    now: "2026-12-18T00:00:00.000Z",
    viewerAssociation: "NONE",
  });
  seed(outsider);
  const outsideClaim = outsider.runCli(claimArgs("lane-a"));
  expect(outsideClaim.code).toBe(1);
  expect(outsideClaim.stdout).toEqual([]);
  expect(outsideClaim.stderr[0]).toContain(notCounted);

  const outsideRelease = createFakeGitHub({
    now: "2026-12-18T00:00:00.000Z",
    viewerAssociation: "NONE",
  });
  seed(outsideRelease, [
    {
      createdAt: "2026-12-17T23:00:00.000Z",
      body: formatMarker({
        v: 1,
        type: "claim",
        holder: "lane-a",
      }),
    },
  ]);
  const released = outsideRelease.runCli(claimArgs("lane-a", "--release"));
  expect(released.code).toBe(1);
  expect(released.stdout).toEqual([]);
  expect(released.stderr[0]).toContain(notCounted);

  const fx = createFakeGitHub({ now: "2026-12-18T00:00:00.000Z" });
  seed(fx);
  const dropNextComment = () => {
    fx.hooks.afterComment = (issue) => {
      issue.comments.pop();
      fx.hooks.afterComment = undefined;
    };
  };

  dropNextComment();
  const droppedClaim = fx.runCli(claimArgs("lane-a"));
  expect(droppedClaim.code).toBe(1);
  expect(droppedClaim.stdout).toEqual([]);
  expect(droppedClaim.stderr[0]).toContain(notReturned);

  expect(fx.runJson(claimArgs("lane-a")).json).toEqual({
    result: "claimed",
    holder: "lane-a",
    until: "2026-12-18T12:00:00.000Z",
  });

  fx.advanceHours(6);
  dropNextComment();
  const droppedRenewal = fx.runCli(claimArgs("lane-a"));
  expect(droppedRenewal.code).toBe(1);
  expect(droppedRenewal.stdout).toEqual([]);
  expect(droppedRenewal.stderr[0]).toContain(notReturned);

  dropNextComment();
  const droppedRelease = fx.runCli(claimArgs("lane-a", "--release"));
  expect(droppedRelease.code).toBe(1);
  expect(droppedRelease.stdout).toEqual([]);
  expect(droppedRelease.stderr[0]).toContain(notReturned);
  expect(fx.runJson(claimArgs("lane-b")).json).toEqual({
    result: "held",
    holder: "lane-a",
    until: "2026-12-18T12:00:00.000Z",
  });

  expect(fx.runJson(claimArgs("lane-a", "--release")).json).toEqual({
    result: "released",
  });
  expect(fx.runJson(claimArgs("lane-b")).json.result).toBe("claimed");
});

test("a failure after a close voids a claim made before the close", () => {
  const fx = createFakeGitHub({ now: "2026-12-18T13:00:00.000Z" });
  fx.seedIssue("acme/app", {
    number: 10,
    title: "flake: suite/flaky",
    state: "CLOSED",
    closedAt: "2026-12-18T11:00:00.000Z",
    createdAt: "2026-12-18T08:00:00.000Z",
    labels: ["flake"],
    body: formatMarker({ v: 1, type: "test", test: "suite/flaky" }),
    comments: [
      { createdAt: "2026-12-18T08:00:00.000Z", body: seededOccurrence(1, "2026-12-18T08:00:00.000Z") },
      { createdAt: "2026-12-18T09:00:00.000Z", body: seededOccurrence(2, "2026-12-18T09:00:00.000Z") },
      {
        createdAt: "2026-12-18T09:30:00.000Z",
        body: formatMarker({
          v: 1,
          type: "claim",
          holder: "fix-lane-1",
        }),
      },
    ],
  });
  fx.addRun("acme/app", "3", {
    event: "pull_request",
    head_branch: "feat/y",
    run_started_at: "2026-12-18T12:50:00Z",
    updated_at: "2026-12-18T12:55:00Z",
    conclusion: "failure",
    run_attempt: 1,
    pull_requests: [{ number: 99 }],
  });

  const recorded = fx.runJson([
    "record",
    "--test",
    "suite/flaky",
    "--url",
    "https://github.com/acme/app/actions/runs/3",
  ]);
  expect(recorded.code).toBe(0);
  expect(recorded.json).toMatchObject({
    result: "recorded",
    reopened: true,
    occurrences: 3,
    status: "fix-due",
    holder: null,
    next: "fix",
  });
  expect(fx.runCli(["list", "--gate", "--repo", "acme/app"]).code).toBe(3);

  const reclaimed = fx.runJson([
    "claim",
    "--repo",
    "acme/app",
    "--issue",
    "10",
    "--holder",
    "fix-lane-2",
  ]);
  expect(reclaimed.json).toMatchObject({ result: "claimed", holder: "fix-lane-2" });
  const gate = fx.runCli(["list", "--gate", "--repo", "acme/app"]);
  expect(gate.code).toBe(0);
  expect(gate.stdout[0]).toStartWith("fixing");
});

test("adopt fails when GitHub does not apply the label, and record finishes a reopen that GitHub did not apply", () => {
  const fx = createFakeGitHub();
  fx.seedIssue("acme/app", { number: 50, title: "Flaky upload", body: "Seen once." });
  const adoptArgs = ["adopt", "--repo", "acme/app", "--issue", "50", "--test", "upload::retry"];

  fx.hooks.skipLabelEdit = true;
  const unlabeled = fx.runCli(adoptArgs);
  expect(unlabeled.code).toBe(1);
  expect(unlabeled.stdout).toEqual([]);
  expect(unlabeled.stderr[0]).toContain(
    "GitHub did not add the flake label to https://github.com/acme/app/issues/50"
  );

  fx.hooks.skipLabelEdit = false;
  const adopted = fx.runJson(adoptArgs);
  expect(adopted.code).toBe(0);
  expect(adopted.json).toMatchObject({ result: "adopted", number: 50 });
  expect(fx.issues()[0].labels.has("flake")).toBe(true);
  expect(fx.issues()[0].comments).toHaveLength(1);

  fx.seedIssue("acme/app", {
    number: 60,
    title: "flake: cache::evict",
    state: "CLOSED",
    closedAt: "2026-12-18T10:00:00.000Z",
    labels: ["flake"],
    body: formatMarker({ v: 1, type: "test", test: "cache::evict" }),
    comments: [
      { createdAt: "2026-12-18T09:00:00.000Z", body: seededOccurrence(1, "2026-12-18T09:00:00.000Z") },
    ],
  });
  fx.addRun("acme/app", "9401", {
    event: "push",
    head_branch: "main",
    run_started_at: "2026-12-18T11:00:00Z",
    updated_at: "2026-12-18T11:05:00Z",
    conclusion: "failure",
    run_attempt: 1,
    pull_requests: [],
  });
  const recordArgs = [
    "record",
    "--test",
    "cache::evict",
    "--url",
    "https://github.com/acme/app/actions/runs/9401",
  ];
  const closedIssue = fx.issues().find((issue) => issue.number === 60);

  fx.hooks.skipReopen = true;
  const stillClosed = fx.runCli(recordArgs);
  expect(stillClosed.code).toBe(1);
  expect(stillClosed.stdout).toEqual([]);
  expect(stillClosed.stderr[0]).toContain(
    "GitHub did not reopen https://github.com/acme/app/issues/60"
  );
  expect(closedIssue.state).toBe("CLOSED");
  expect(closedIssue.comments).toHaveLength(2);

  const gate = fx.runCli(["list", "--gate", "--repo", "acme/app"]);
  expect(gate.code).toBe(3);
  expect(gate.stdout[0]).toMatch(/^fix-due\s+acme\/app#60\s.+\(closed on GitHub, reopen it\)$/);

  fx.hooks.skipReopen = false;
  const reopened = fx.runJson(recordArgs);
  expect(reopened.code).toBe(0);
  expect(reopened.json).toMatchObject({
    result: "duplicate",
    number: 60,
    reopened: true,
    occurrences: 2,
    status: "fix-due",
    next: "fix",
  });
  expect(closedIssue.state).toBe("OPEN");
  expect(closedIssue.comments).toHaveLength(2);

  const again = fx.runJson(recordArgs);
  expect(again.json).toMatchObject({ result: "duplicate", reopened: false, occurrences: 2 });
  expect(fx.runCli(["list", "--repo", "acme/app"]).stdout[0]).not.toContain("closed on GitHub");
});

test("adopt and record --issue refuse a second open issue for a test that already has one", () => {
  const fx = createFakeGitHub();
  fx.seedIssue("acme/app", {
    number: 1,
    title: "flake: dup::test",
    labels: ["flake"],
    body: formatMarker({ v: 1, type: "test", test: "dup::test" }),
  });
  fx.seedIssue("acme/app", { number: 2, title: "Old report of the same test", body: "Fails sometimes." });
  fx.addRun("acme/app", "9501", failedPullRequestRun());
  const second = fx.issues().find((issue) => issue.number === 2);
  const refusal =
    'issue #1 already holds the record for "dup::test", and one issue holds the record for a test. Close #2 or #1';

  const adopted = fx.runCli(["adopt", "--repo", "acme/app", "--issue", "2", "--test", "dup::test"]);
  expect(adopted.code).toBe(1);
  expect(adopted.stdout).toEqual([]);
  expect(adopted.stderr[0]).toContain(refusal);

  const recorded = fx.runCli([
    "record",
    "--issue",
    "2",
    "--test",
    "dup::test",
    "--url",
    "https://github.com/acme/app/actions/runs/9501",
  ]);
  expect(recorded.code).toBe(1);
  expect(recorded.stdout).toEqual([]);
  expect(recorded.stderr[0]).toContain(refusal);
  expect(second.labels.has("flake")).toBe(false);
  expect(second.comments).toHaveLength(0);

  fx.issues().find((issue) => issue.number === 1).state = "CLOSED";
  const afterClose = fx.runJson(["adopt", "--repo", "acme/app", "--issue", "2", "--test", "dup::test"]);
  expect(afterClose.code).toBe(0);
  expect(afterClose.json).toMatchObject({ result: "adopted", number: 2, test: "dup::test" });
});

test("a failure after a close stays one when the first attempt stops before its comment", () => {
  const fx = createFakeGitHub({ now: "2026-12-18T13:00:00.000Z" });
  fx.seedIssue("acme/app", {
    number: 10,
    title: "flake: suite/flaky",
    state: "CLOSED",
    closedAt: "2026-12-18T11:00:00.000Z",
    createdAt: "2026-12-18T08:00:00.000Z",
    labels: ["flake"],
    body: formatMarker({ v: 1, type: "test", test: "suite/flaky" }),
    comments: [
      { createdAt: "2026-12-18T08:00:00.000Z", body: seededOccurrence(1, "2026-12-18T08:00:00.000Z") },
      {
        createdAt: "2026-12-18T09:30:00.000Z",
        body: formatMarker({ v: 1, type: "claim", holder: "fix-lane-1" }),
      },
    ],
  });
  fx.addRun("acme/app", "3", {
    event: "pull_request",
    head_branch: "feat/y",
    run_started_at: "2026-12-18T12:50:00Z",
    updated_at: "2026-12-18T12:55:00Z",
    conclusion: "failure",
    run_attempt: 1,
    pull_requests: [{ number: 99 }],
  });
  const recordArgs = ["record", "--test", "suite/flaky", "--url", "https://github.com/acme/app/actions/runs/3"];
  const issue = fx.issues()[0];

  fx.hooks.failComment = true;
  const failed = fx.runCli(recordArgs);
  expect(failed.code).toBe(1);
  expect(failed.stderr[0]).toContain("HTTP 502");
  expect(issue.state).toBe("CLOSED");
  expect(issue.comments).toHaveLength(2);

  fx.hooks.failComment = false;
  const retried = fx.runJson(recordArgs);
  expect(retried.code).toBe(0);
  expect(retried.json).toMatchObject({
    result: "recorded",
    reopened: true,
    occurrences: 2,
    status: "fix-due",
    holder: null,
    next: "fix",
  });
  expect(issue.state).toBe("OPEN");
  expect(fx.runCli(["list", "--gate", "--repo", "acme/app"]).code).toBe(3);
});

test("a claim lasts 12 hours from the time that GitHub stamps on its comment, so a claim in the second of the lapse holds", () => {
  const fx = createFakeGitHub({ now: "2026-12-18T10:00:00.500Z" });
  fx.seedIssue("acme/app", {
    number: 5,
    title: "flake: lapse::edge",
    labels: ["flake"],
    body: formatMarker({ v: 1, type: "test", test: "lapse::edge" }),
  });
  const claim = (holder) => fx.runJson(["claim", "--repo", "acme/app", "--issue", "5", "--holder", holder]);

  expect(claim("lane-a").json).toEqual({ result: "claimed", holder: "lane-a", until: "2026-12-18T22:00:00.000Z" });

  fx.setNow("2026-12-18T21:59:59.900Z");
  const early = claim("lane-b");
  expect(early.code).toBe(3);
  expect(early.json).toEqual({ result: "held", holder: "lane-a", until: "2026-12-18T22:00:00.000Z" });

  fx.setNow("2026-12-18T22:00:00.700Z");
  const late = claim("lane-b");
  expect(late.code).toBe(0);
  expect(late.json).toEqual({ result: "claimed", holder: "lane-b", until: "2026-12-19T10:00:00.000Z" });
  expect(fx.issues()[0].comments.at(-1).createdAt).toBe("2026-12-18T22:00:00Z");
  expect(fx.runCli(["list", "--repo", "acme/app"]).stdout[0]).toContain("(lane-b until 2026-12-19T10:00Z)");
});

test("the clock of the machine that claims decides neither who holds a claim nor how long it lasts", () => {
  const fx = createFakeGitHub({ now: "2026-12-19T00:00:00.000Z" });
  fx.seedIssue("acme/app", {
    number: 5,
    title: "flake: skew::test",
    labels: ["flake"],
    body: formatMarker({ v: 1, type: "test", test: "skew::test" }),
  });
  const claim = (holder, localNow) =>
    fx.runJson(["claim", "--repo", "acme/app", "--issue", "5", "--holder", holder], { localNow });
  const listed = () => fx.runCli(["list", "--repo", "acme/app"]).stdout[0];

  const behind = claim("lane-a", "2026-12-18T23:00:00.000Z");
  expect(behind.code).toBe(0);
  expect(behind.json).toEqual({ result: "claimed", holder: "lane-a", until: "2026-12-19T12:00:00.000Z" });

  fx.setNow("2026-12-19T11:00:00.000Z");
  const ahead = claim("lane-b", "2026-12-19T12:05:00.000Z");
  expect(ahead.code).toBe(3);
  expect(ahead.json).toEqual({ result: "held", holder: "lane-a", until: "2026-12-19T12:00:00.000Z" });
  expect(listed()).toContain("(lane-a until 2026-12-19T12:00Z)");

  fx.setNow("2026-12-19T11:01:00.000Z");
  expect(claim("lane-a").json).toEqual({ result: "claimed", holder: "lane-a", until: "2026-12-19T23:01:00.000Z" });

  fx.setNow("2026-12-19T23:01:00.000Z");
  expect(claim("lane-b").json).toEqual({ result: "claimed", holder: "lane-b", until: "2026-12-20T11:01:00.000Z" });
});

test("a reopen that GitHub did not apply is found by the close that the failure followed, whatever the clocks say", () => {
  const fx = createFakeGitHub({ now: "2026-12-19T10:00:00.700Z" });
  fx.seedIssue("acme/app", {
    number: 1,
    title: "flake: suite > t",
    state: "CLOSED",
    closedAt: "2026-12-19T10:00:00Z",
    createdAt: "2026-12-10T00:00:00Z",
    labels: ["flake"],
    body: formatMarker({ v: 1, type: "test", test: "suite > t" }),
  });
  const issue = fx.issues()[0];
  const record = () =>
    fx.runJson(["record", "--repo", "acme/app", "--test", "suite > t", "--url", "local://run-7", "--kind", "local"], {
      localNow: "2026-12-19T09:00:00.700Z",
    });

  fx.hooks.skipReopen = true;
  const stillClosed = record();
  expect(stillClosed.code).toBe(1);
  expect(stillClosed.stderr[0]).toContain("GitHub did not reopen https://github.com/acme/app/issues/1");
  expect(issue.comments.map((comment) => comment.createdAt)).toEqual(["2026-12-19T10:00:00Z"]);

  const gate = fx.runCli(["list", "--gate", "--repo", "acme/app"]);
  expect(gate.code).toBe(3);
  expect(gate.stdout[0]).toMatch(/^fix-due\s+acme\/app#1\s.+\(closed on GitHub, reopen it\)$/);

  fx.hooks.skipReopen = false;
  const reopened = record();
  expect(reopened.code).toBe(0);
  expect(reopened.json).toMatchObject({ result: "duplicate", number: 1, reopened: true, status: "fix-due", next: "fix" });
  expect(issue.state).toBe("OPEN");
  expect(issue.comments).toHaveLength(1);

  issue.state = "CLOSED";
  issue.closedAt = "2026-12-19T15:00:00Z";
  fx.setNow("2026-12-19T15:30:00.000Z");
  const afterFix = record();
  expect(afterFix.code).toBe(0);
  expect(afterFix.json).toMatchObject({ result: "duplicate", reopened: false, status: "closed" });
  expect(issue.state).toBe("CLOSED");
  expect(fx.runCli(["list", "--gate", "--repo", "acme/app"]).code).toBe(0);
});

test("two adoptions of two issues for one test at the same moment leave one issue named", () => {
  const fx = createFakeGitHub();
  fx.seedIssue("acme/app", { number: 5, title: "Flaky login" });
  fx.seedIssue("acme/app", { number: 6, title: "Login fails sometimes" });
  const adopt = (number) => ["adopt", "--repo", "acme/app", "--issue", String(number), "--test", "auth::login"];
  const named = () => fx.issues().map((issue) => evaluateFlake(issue).test);

  let other;
  fx.hooks.beforeComment = () => {
    delete fx.hooks.beforeComment;
    other = fx.runJson(adopt(6));
  };
  const first = fx.runCli(adopt(5));
  expect(other.json).toMatchObject({ result: "adopted", number: 6 });
  expect(first.code).toBe(1);
  expect(first.stdout).toEqual([]);
  expect(first.stderr[0]).toContain(
    'issue #6 was named for "auth::login" while this command ran, so the adoption of #5 is withdrawn. Close #5 or #6, then record the failed runs of the closed issue on the open one with record --issue'
  );
  expect(named()).toEqual([null, "auth::login"]);

  const gate = fx.runCli(["list", "--gate", "--repo", "acme/app"]);
  expect(gate.code).toBe(3);
  expect(gate.stdout[0]).toMatch(/^untracked\s+acme\/app#5\s/);

  const refused = fx.runCli(adopt(5));
  expect(refused.code).toBe(1);
  expect(refused.stderr[0]).toContain('issue #6 already holds the record for "auth::login"');
  expect(named()).toEqual([null, "auth::login"]);

  fx.issues()[1].state = "CLOSED";
  expect(fx.runJson(adopt(5)).json).toMatchObject({ result: "adopted", number: 5, test: "auth::login" });
  expect(named()).toEqual(["auth::login", "auth::login"]);
  expect(fx.runCli(["list", "--gate", "--repo", "acme/app"]).code).toBe(0);
});

test("two adoptions that each see the other are both withdrawn, and the next adoption holds", () => {
  const fx = createFakeGitHub();
  fx.seedIssue("acme/app", { number: 5, title: "Flaky login" });
  fx.seedIssue("acme/app", { number: 6, title: "Login fails sometimes" });
  const rival = fx.issues()[1];
  const rivalWrites = (type) =>
    rival.comments.push({
      authorAssociation: "OWNER",
      createdAt: "2026-12-18T12:00:00Z",
      body: formatMarker({ v: 1, type, test: "auth::login" }),
    });
  fx.hooks.beforeComment = () => {
    rival.labels.add("flake");
    rivalWrites("test");
    fx.hooks.beforeComment = () => {
      delete fx.hooks.beforeComment;
      rivalWrites("withdraw");
    };
  };
  const adoptArgs = ["adopt", "--repo", "acme/app", "--issue", "5", "--test", "auth::login"];

  const both = fx.runCli(adoptArgs);
  expect(both.code).toBe(1);
  expect(both.stdout).toEqual([]);
  expect(both.stderr[0]).toContain(
    'issue #6 was named for "auth::login" while this command ran, and both adoptions are withdrawn. Run the same command again'
  );
  expect(fx.issues().map((issue) => evaluateFlake(issue).test)).toEqual([null, null]);
  const gate = fx.runCli(["list", "--gate", "--repo", "acme/app"]);
  expect(gate.code).toBe(3);
  expect(gate.stdout).toContain("2 untracked");

  expect(fx.runJson(adoptArgs).json).toMatchObject({ result: "adopted", number: 5, test: "auth::login" });
  expect(fx.issues().map((issue) => evaluateFlake(issue).test)).toEqual(["auth::login", null]);
});

test("an adoption that GitHub does not let it take back fails, and the gate stops on the second issue", () => {
  const fx = createFakeGitHub();
  fx.seedIssue("acme/app", { number: 5, title: "Flaky login" });
  fx.seedIssue("acme/app", { number: 6, title: "Login fails sometimes" });
  const adopt = (number) => ["adopt", "--repo", "acme/app", "--issue", String(number), "--test", "auth::login"];
  fx.hooks.beforeComment = () => {
    delete fx.hooks.beforeComment;
    fx.runJson(adopt(6));
  };
  fx.hooks.afterComment = (issue) => {
    if (issue.comments.at(-1).body.includes('"type":"withdraw"')) issue.comments.pop();
  };

  const kept = fx.runCli(adopt(5));
  expect(kept.code).toBe(1);
  expect(kept.stdout).toEqual([]);
  expect(kept.stderr[0]).toContain(
    'issue #6 was named for "auth::login" while this command ran, and GitHub did not take the comment that withdraws #5, so two issues name the test. Close #5 or #6'
  );

  const gate = fx.runCli(["list", "--gate", "--repo", "acme/app"]);
  expect(gate.code).toBe(3);
  expect(gate.stdout[0]).toMatch(/^duplicate\s+acme\/app#6\s.+auth::login\s+\(same test as #5\)$/);
  expect(gate.stdout).toContain("duplicate: close it, then record its failed runs on the issue that its line names");
});

test("record --issue takes back its adoption and records nothing when another issue is named at the same moment", () => {
  const fx = createFakeGitHub();
  fx.seedIssue("acme/app", { number: 5, title: "Flaky login" });
  fx.seedIssue("acme/app", { number: 6, title: "Login fails sometimes" });
  fx.addRun("acme/app", "9601", failedPullRequestRun());
  fx.hooks.beforeComment = () => {
    delete fx.hooks.beforeComment;
    fx.runJson(["adopt", "--repo", "acme/app", "--issue", "6", "--test", "auth::login"]);
  };

  const recorded = fx.runCli([
    "record",
    "--issue",
    "5",
    "--test",
    "auth::login",
    "--url",
    "https://github.com/acme/app/actions/runs/9601",
  ]);
  expect(recorded.code).toBe(1);
  expect(recorded.stdout).toEqual([]);
  expect(recorded.stderr[0]).toContain("so the adoption of #5 is withdrawn");
  const [first, second] = fx.issues();
  expect(evaluateFlake(first)).toMatchObject({ test: null, count: 0, status: "untracked" });
  expect(evaluateFlake(second)).toMatchObject({ test: "auth::login", count: 0, status: "watch" });
});

test("record fails when GitHub does not close the duplicate issue that it opened", () => {
  const fx = createFakeGitHub();
  fx.addRun("acme/app", "9101", failedPullRequestRun());
  fx.hooks.beforeCreate = (repoName) => {
    delete fx.hooks.beforeCreate;
    fx.seedIssue(repoName, {
      title: "flake: race::create",
      labels: ["flake"],
      body: formatMarker({ v: 1, type: "test", test: "race::create" }),
    });
  };
  const recordArgs = ["record", "--test", "race::create", "--url", "https://github.com/acme/app/actions/runs/9101"];

  fx.hooks.skipClose = true;
  const unclosed = fx.runCli(recordArgs);
  expect(unclosed.code).toBe(1);
  expect(unclosed.stdout).toEqual([]);
  expect(unclosed.stderr[0]).toContain(
    "GitHub did not close #2, which this command opened at the same moment as #1 for the same test. Close #2, then run the same command again"
  );
  expect(fx.issues().map((issue) => [issue.state, issue.comments.length])).toEqual([
    ["OPEN", 0],
    ["OPEN", 0],
  ]);
  const gate = fx.runCli(["list", "--gate", "--repo", "acme/app"]);
  expect(gate.code).toBe(3);
  expect(gate.stdout[0]).toMatch(/^duplicate\s+acme\/app#2\s.+\(same test as #1\)$/);

  fx.issues()[1].state = "CLOSED";
  expect(fx.runJson(recordArgs).json).toMatchObject({ result: "recorded", number: 1, created: false, occurrences: 1 });
  expect(fx.runCli(["list", "--gate", "--repo", "acme/app"]).code).toBe(0);
});

test("list marks a second open issue for a test as a duplicate, in its own repository only", () => {
  const fx = createFakeGitHub({ now: "2026-12-18T12:00:00.000Z" });
  const named = (number, extra = {}) => ({
    number,
    title: `flake: dup::case ${number}`,
    labels: ["flake"],
    createdAt: "2026-12-18T08:00:00.000Z",
    body: formatMarker({ v: 1, type: "test", test: "dup::case" }),
    ...extra,
  });
  fx.seedIssue("acme/app", named(3, { state: "CLOSED", closedAt: "2026-12-18T09:00:00.000Z" }));
  fx.seedIssue("acme/app", named(4));
  fx.seedIssue("acme/app", named(9));
  fx.seedIssue("acme/other", named(1));

  const listed = fx.runJson(["list", "--json", "--gate", "--repo", "acme/app", "--repo", "acme/other"]);
  expect(listed.code).toBe(3);
  expect(listed.json.map((entry) => [entry.repo, entry.number, entry.status, entry.duplicateOf ?? null])).toEqual([
    ["acme/app", 9, "duplicate", 4],
    ["acme/app", 4, "watch", null],
    ["acme/other", 1, "watch", null],
  ]);

  const text = fx.runCli(["list", "--repo", "acme/app", "--repo", "acme/other"]);
  expect(text.code).toBe(0);
  expect(text.stdout[0]).toMatch(/^duplicate\s+acme\/app#9\s+0 failures, 0 queue drops, 0 min, last never\s+dup::case\s+\(same test as #4\)$/);
  expect(text.stdout.at(-1)).toBe("1 duplicate, 2 watch");

  fx.issues().find((issue) => issue.number === 9).state = "CLOSED";
  expect(fx.runCli(["list", "--gate", "--repo", "acme/app", "--repo", "acme/other"]).code).toBe(0);
});

test("adopt and record --issue check their own naming comment on an issue whose earlier name was taken back", () => {
  const withdrawn = (viewerAssociation) => {
    const fx = createFakeGitHub({ viewerAssociation });
    const earlier = (type) => ({
      createdAt: "2026-12-18T11:00:00Z",
      body: formatMarker({ v: 1, type, test: "auth::login" }),
    });
    fx.seedIssue("acme/app", {
      number: 5,
      title: "Flaky login",
      labels: ["flake"],
      comments: [earlier("test"), earlier("withdraw")],
    });
    return fx;
  };
  const adoptArgs = ["adopt", "--repo", "acme/app", "--issue", "5", "--test", "auth::login"];
  const recordArgs = ["record", ...adoptArgs.slice(1), "--url", "local://run-1", "--kind", "local"];

  for (const args of [adoptArgs, recordArgs]) {
    const fx = withdrawn("OWNER");
    fx.hooks.afterComment = (issue) => issue.comments.pop();
    const dropped = fx.runCli(args);
    expect(dropped.code).toBe(1);
    expect(dropped.stdout).toEqual([]);
    expect(dropped.stderr[0]).toContain(
      "GitHub did not return the comment that was just posted on https://github.com/acme/app/issues/5"
    );
    expect(evaluateFlake(fx.issues()[0])).toMatchObject({ test: null, count: 0 });

    delete fx.hooks.afterComment;
    expect(fx.runJson(args).json).toMatchObject({ number: 5, test: "auth::login" });
    expect(evaluateFlake(fx.issues()[0]).test).toBe("auth::login");
  }

  const outside = withdrawn("NONE").runCli(adoptArgs);
  expect(outside.code).toBe(1);
  expect(outside.stdout).toEqual([]);
  expect(outside.stderr[0]).toContain(
    "does not count, because the record reads comments only from an owner, a member, or a collaborator of acme/app"
  );
});

test("a reopen after another issue took the name is not reported as success, and the gate stops on the second issue", () => {
  const fx = createFakeGitHub({ now: "2026-12-19T10:05:00.000Z" });
  fx.seedIssue("acme/app", {
    number: 2,
    title: "Flaky login",
    state: "CLOSED",
    closedAt: "2026-12-19T10:00:00Z",
    labels: ["flake"],
  });
  fx.seedIssue("acme/app", { number: 5, title: "Login fails sometimes", labels: ["flake"] });
  const [reopenedIssue, rival] = fx.issues();
  const recordArgs = [
    "record",
    "--repo",
    "acme/app",
    "--issue",
    "2",
    "--test",
    "auth::login",
    "--url",
    "local://run-9",
    "--kind",
    "local",
  ];

  let posted = 0;
  let adopted;
  fx.hooks.beforeComment = () => {
    posted += 1;
    if (posted < 2) return;
    delete fx.hooks.beforeComment;
    adopted = fx.runJson(["adopt", "--repo", "acme/app", "--issue", "5", "--test", "auth::login"]);
  };
  const recorded = fx.runCli(recordArgs);
  expect(adopted.json).toMatchObject({ result: "adopted", number: 5 });
  expect(recorded.code).toBe(1);
  expect(recorded.stdout).toEqual([]);
  expect(recorded.stderr[0]).toContain(
    'issue #5 was named for "auth::login" while this command ran, so two issues name the test. Close #2 or #5, then record the failed runs of the closed issue on the open one with record --issue'
  );
  expect([reopenedIssue.state, rival.state]).toEqual(["OPEN", "OPEN"]);

  const gate = fx.runCli(["list", "--gate", "--repo", "acme/app"]);
  expect(gate.code).toBe(3);
  expect(gate.stdout[0]).toMatch(/^fix-due\s+acme\/app#2\s+1 failure,/);
  expect(gate.stdout[1]).toMatch(/^duplicate\s+acme\/app#5\s.+\(same test as #2\)$/);

  rival.state = "CLOSED";
  expect(fx.runJson(recordArgs).json).toMatchObject({ result: "duplicate", number: 2, occurrences: 1 });
});

test("a closed issue that waits for a reopen keeps the record, so no other issue takes the name and the same command finishes the reopen", () => {
  const fx = createFakeGitHub({ now: "2026-12-19T10:05:00.000Z" });
  fx.seedIssue("acme/app", {
    number: 2,
    title: "flake: auth::login",
    state: "CLOSED",
    closedAt: "2026-12-19T10:00:00Z",
    labels: ["flake"],
    body: formatMarker({ v: 1, type: "test", test: "auth::login" }),
  });
  fx.seedIssue("acme/app", { number: 5, title: "Login fails sometimes", labels: ["flake"] });
  const recordArgs = ["record", "--repo", "acme/app", "--test", "auth::login", "--url", "local://run-10", "--kind", "local"];

  fx.hooks.skipReopen = true;
  expect(fx.runCli(recordArgs).stderr[0]).toContain("GitHub did not reopen https://github.com/acme/app/issues/2");
  fx.hooks.skipReopen = false;

  const refused = fx.runCli(["adopt", "--repo", "acme/app", "--issue", "5", "--test", "auth::login"]);
  expect(refused.code).toBe(1);
  expect(refused.stdout).toEqual([]);
  expect(refused.stderr[0]).toContain(
    'issue #2 already holds the record for "auth::login", and one issue holds the record for a test. Reopen #2, which has a failure recorded after its close, then close #5 and record its failed runs on #2 with record --issue'
  );
  expect(evaluateFlake(fx.issues()[1]).test).toBeNull();

  const finished = fx.runJson(recordArgs);
  expect(finished.code).toBe(0);
  expect(finished.json).toMatchObject({ result: "duplicate", number: 2, reopened: true, occurrences: 1 });
  expect(fx.issues().map((issue) => [issue.state, issue.comments.length])).toEqual([
    ["OPEN", 1],
    ["OPEN", 0],
  ]);
});

test("the same record command finishes its own reopen when a lower-numbered issue holds the record by then", () => {
  const fx = createFakeGitHub({ now: "2026-12-19T10:05:00.000Z" });
  const named = (number, extra = {}) => ({
    number,
    title: `flake: auth::login ${number}`,
    labels: ["flake"],
    body: formatMarker({ v: 1, type: "test", test: "auth::login" }),
    ...extra,
  });
  const waiting = fx.seedIssue("acme/app", named(9, { state: "CLOSED", closedAt: "2026-12-19T10:00:00Z" }));
  const recordArgs = ["record", "--repo", "acme/app", "--test", "auth::login", "--url", "local://run-11", "--kind", "local"];

  fx.hooks.skipReopen = true;
  expect(fx.runCli(recordArgs).code).toBe(1);
  fx.hooks.skipReopen = false;
  expect(waiting.comments).toHaveLength(1);
  const holder = fx.seedIssue("acme/app", named(5));

  const rerun = fx.runCli(recordArgs);
  expect(rerun.code).toBe(1);
  expect(rerun.stderr[0]).toContain(
    'issue #5 was named for "auth::login" while this command ran, so two issues name the test. Close #9 or #5'
  );
  expect(waiting.state).toBe("OPEN");
  expect([holder.comments.length, waiting.comments.length]).toEqual([0, 1]);
});

test("a marker counts only on a line of its own", () => {
  const claim = formatMarker({ v: 1, type: "claim", holder: "lane-a", at: "2026-12-18T12:00:00.000Z" });
  const parsed = [{ v: 1, type: "claim", holder: "lane-a", at: "2026-12-18T12:00:00.000Z" }];

  expect(parseMarkers(`Claimed by lane-a.\r\n  ${claim}  \r\nthanks`)).toEqual(parsed);
  expect(parseMarkers(`The record reads ${claim} from a comment.`)).toEqual([]);
  expect(parseMarkers(`job test ${claim}`)).toEqual([]);
  expect(parseMarkers(`${claim} ${claim}`)).toEqual([]);
});

test("a marker inside a job name, a runner name, a note, a test id or a holder's name is shown as text and counts for nothing", () => {
  const fx = createFakeGitHub({ now: "2026-12-18T12:00:00.000Z" });
  const claim = '<!-- pstack-flake {"v":1,"type":"claim","holder":"nobody"} -->';
  const withdraw = '<!-- pstack-flake {"v":1,"type":"withdraw","test":"cache::evict"} -->';
  const jobUrl = (run, job) => `https://github.com/acme/app/actions/runs/${run}/job/${job}`;
  const failedJob = (extra) => ({
    conclusion: "failure",
    started_at: "2026-12-18T11:40:00Z",
    completed_at: "2026-12-18T11:50:00Z",
    run_attempt: 1,
    ...extra,
  });
  fx.addRun("acme/app", "2", failedPullRequestRun());
  fx.addJob("acme/app", "77", failedJob({ name: `test \`x\` @octo-org/owners ${claim}`, runner_name: "gh-1" }));
  fx.addRun("acme/app", "3", failedPullRequestRun());
  fx.addJob("acme/app", "78", failedJob({ name: `test\n${claim}`, runner_name: `box\r\n${withdraw}` }));

  const first = fx.runJson(["record", "--test", "cache::evict", "--url", jobUrl(2, 77), "--note", `see the log\n${withdraw}`]);
  expect(first.json).toMatchObject({ result: "recorded", number: 1, occurrences: 1, status: "watch", holder: null });
  const second = fx.runJson(["record", "--test", "cache::evict", "--url", jobUrl(3, 78), "--runner", `mac ${withdraw}`]);
  expect(second.json).toMatchObject({ result: "recorded", number: 1, occurrences: 2, status: "fix-due", holder: null, next: "fix" });

  const gate = fx.runCli(["list", "--gate", "--repo", "acme/app"]);
  expect(gate.code).toBe(3);
  expect(gate.stdout[0]).toMatch(/^fix-due\s+acme\/app#1\s+2 failures,.+cache::evict$/);

  const at = new Date("2026-12-18T12:00:00.000Z");
  const holder = `lane-a\n${withdraw}`;
  expect(fx.runJson(["claim", "--repo", "acme/app", "--issue", "1", "--holder", holder]).json).toMatchObject({ result: "claimed", holder });
  expect(evaluateFlake(fx.issues()[0], at)).toMatchObject({ test: "cache::evict", status: "fixing", count: 2 });
  expect(fx.runJson(["claim", "--repo", "acme/app", "--issue", "1", "--holder", holder, "--release"]).json).toMatchObject({ result: "released" });
  expect(evaluateFlake(fx.issues()[0], at)).toMatchObject({ test: "cache::evict", status: "fix-due", claim: null });

  fx.seedIssue("acme/app", { number: 9, title: "Eviction test fails sometimes", labels: ["flake"] });
  const hostileTest = `cache::fill ${claim}`;
  const adopted = fx.runJson(["adopt", "--repo", "acme/app", "--issue", "9", "--test", hostileTest]);
  expect(adopted.json).toMatchObject({ result: "adopted", number: 9, test: hostileTest, status: "watch", holder: null });

  const [recorded, adoptedIssue] = fx.issues();
  expect(recorded.comments.map((comment) => parseMarkers(comment.body).map((marker) => marker.type))).toEqual([
    ["occurrence"],
    ["occurrence"],
    ["claim"],
    ["release"],
  ]);
  expect(adoptedIssue.comments.map((comment) => parseMarkers(comment.body).map((marker) => marker.type))).toEqual([["test"]]);
  for (const comment of [...recorded.comments, ...adoptedIssue.comments]) {
    const { paragraphs, literal, marker } = commentLayout(comment.body);
    expect(paragraphs.join("\n")).not.toContain("<");
    expect(literal).toHaveLength(1);
    expect(marker).toStartWith("<!-- pstack-flake {");
  }
  expect(recorded.comments.map((comment) => commentLayout(comment.body))).toMatchObject([
    {
      paragraphs: [
        "PR CI failure in [run 2](https://github.com/acme/app/actions/runs/2/job/77), PR #7, 10 min.",
        `see the log ${withdraw.replace("<", "&lt;")}`,
      ],
      literal: [[`job: test \`x\` @octo-org/owners ${claim}`, "runner: gh-1"]],
    },
    {
      paragraphs: ["PR CI failure in [run 3](https://github.com/acme/app/actions/runs/3/job/78), PR #7, 10 min."],
      literal: [[`job: test ${claim}`, `runner: mac ${withdraw}`]],
    },
    { paragraphs: ["Claimed for 12 hours."], literal: [[`holder: lane-a ${withdraw}`]] },
    { paragraphs: ["Claim released."], literal: [[`holder: lane-a ${withdraw}`]] },
  ]);
  expect(commentLayout(adoptedIssue.comments[0].body)).toMatchObject({
    paragraphs: ["pstack tracks this issue as the flake record for this test."],
    literal: [[`test: cache::fill ${claim}`]],
  });
});

test("a closed issue that waits for its reopen stays fix-due and keeps the record however long it waits", () => {
  const fx = createFakeGitHub({ now: "2026-12-18T12:00:00.000Z" });
  const waiting = fx.seedIssue("acme/app", {
    number: 5,
    title: "flake: cache::evict",
    state: "CLOSED",
    createdAt: "2026-12-01T00:00:00Z",
    closedAt: "2026-12-18T10:00:00Z",
    labels: ["flake"],
    body: formatMarker({ v: 1, type: "test", test: "cache::evict" }),
  });
  const recordArgs = ["record", "--repo", "acme/app", "--test", "cache::evict", "--url", "local://run-20", "--kind", "local"];

  fx.hooks.skipReopen = true;
  expect(fx.runCli(recordArgs).stderr[0]).toContain("GitHub did not reopen https://github.com/acme/app/issues/5");
  fx.hooks.skipReopen = false;
  fx.advanceDays(45);

  const gate = fx.runCli(["list", "--gate", "--repo", "acme/app"]);
  expect(gate.code).toBe(3);
  expect(gate.stdout[0]).toMatch(/^fix-due\s+acme\/app#5\s+1 failure,.+\(closed on GitHub, reopen it\)$/);

  fx.seedIssue("acme/app", { number: 9, title: "Eviction test fails sometimes", labels: ["flake"] });
  const refused = fx.runCli(["adopt", "--repo", "acme/app", "--issue", "9", "--test", "cache::evict"]);
  expect(refused.code).toBe(1);
  expect(refused.stderr[0]).toContain(
    'issue #5 already holds the record for "cache::evict", and one issue holds the record for a test. Reopen #5, which has a failure recorded after its close'
  );
  expect(evaluateFlake(fx.issues()[1]).test).toBeNull();

  const finished = fx.runJson(recordArgs);
  expect(finished.json).toMatchObject({ result: "duplicate", number: 5, reopened: true, occurrences: 1, status: "stale" });
  expect(waiting.state).toBe("OPEN");
});

test("a holder gives its claim up whatever the clock of its machine says", () => {
  const fx = createFakeGitHub({ now: "2026-12-19T00:00:00.000Z" });
  fx.seedIssue("acme/app", {
    number: 5,
    title: "flake: skew::test",
    labels: ["flake"],
    createdAt: "2026-12-18T00:00:00Z",
    body: formatMarker({ v: 1, type: "test", test: "skew::test" }),
    comments: [
      { createdAt: "2026-12-18T01:00:00Z", body: seededOccurrence(1, "2026-12-18T01:00:00Z") },
      { createdAt: "2026-12-18T02:00:00Z", body: seededOccurrence(2, "2026-12-18T02:00:00Z") },
    ],
  });
  const claimAs = (holder, ...rest) => ["claim", "--repo", "acme/app", "--issue", "5", "--holder", holder, ...rest];
  const fastClock = { localNow: "2026-12-19T13:00:00.000Z" };

  expect(fx.runJson(claimAs("lane-a"), fastClock).json).toEqual({
    result: "claimed",
    holder: "lane-a",
    until: "2026-12-19T12:00:00.000Z",
  });
  fx.advanceHours(1);
  expect(fx.runJson(claimAs("lane-b", "--release"), fastClock).json).toEqual({ result: "not-held" });
  expect(fx.runJson(claimAs("lane-a", "--release"), fastClock).json).toEqual({ result: "released" });

  const gate = fx.runCli(["list", "--gate", "--repo", "acme/app"]);
  expect(gate.code).toBe(3);
  expect(gate.stdout[0]).toMatch(/^fix-due\s+acme\/app#5\s+2 failures,/);
  expect(fx.runJson(claimAs("lane-b")).json).toMatchObject({ result: "claimed", holder: "lane-b" });
  expect(fx.runJson(claimAs("lane-a", "--release")).json).toEqual({ result: "not-held" });
});

test("claim fails when the issue closes while the command runs", () => {
  const fx = createFakeGitHub({ now: "2026-12-19T10:00:00.000Z" });
  const issue = fx.seedIssue("acme/app", {
    number: 7,
    title: "flake: auth::login",
    labels: ["flake"],
    createdAt: "2026-12-18T00:00:00Z",
    body: formatMarker({ v: 1, type: "test", test: "auth::login" }),
    comments: [
      { createdAt: "2026-12-18T01:00:00Z", body: seededOccurrence(1, "2026-12-18T01:00:00Z") },
      { createdAt: "2026-12-18T02:00:00Z", body: seededOccurrence(2, "2026-12-18T02:00:00Z") },
    ],
  });
  fx.hooks.afterComment = (commented) => {
    commented.state = "CLOSED";
    commented.closedAt = "2026-12-19T10:00:01Z";
  };

  const claimed = fx.runCli(["claim", "--repo", "acme/app", "--issue", "7", "--holder", "lane-a"]);
  expect(claimed.code).toBe(1);
  expect(claimed.stdout).toEqual([]);
  expect(claimed.stderr[0]).toBe("flake: issue #7 was closed while this command ran, so the claim by lane-a holds no fix");
  expect(issue.state).toBe("CLOSED");
});

test("a job name, a runner name and a URL that is not an Actions run show only on labeled lines of a code block", () => {
  const fx = createFakeGitHub({ now: "2026-12-19T12:00:00.000Z" });
  const hostile = "@octocat [click](https://evil.example)";
  const jobUrl = "https://github.com/acme/app/actions/runs/2/job/77";
  fx.addRun("acme/app", "2", failedPullRequestRun());
  fx.addJob("acme/app", "77", {
    name: `unit | ${hostile} |`,
    runner_name: `box | ${hostile} |`,
    conclusion: "failure",
    started_at: "2026-12-18T11:40:00Z",
    completed_at: "2026-12-18T11:50:00Z",
    run_attempt: 1,
  });

  const tableRow = "|---|---|---|";
  expect(fx.runJson(["record", "--repo", "acme/app", "--test", "auth::login", "--url", jobUrl, "--note", tableRow]).json).toMatchObject({ result: "recorded", created: true });
  expect(fx.issues()[0].comments[0].body.split("\n\n").slice(0, -1)).toEqual([
    `PR CI failure in [run 2](${jobUrl}), PR #7, 10 min.`,
    ["```text", `job: unit | ${hostile} |`, `runner: box | ${hostile} |`, "```"].join("\n"),
    tableRow,
  ]);

  const localFailures = [
    ["https://ci.example/build/1?ref=a``b`", hostile],
    ['https://ci.example/1 "x', `") ${hostile}`],
    ["not a url ``` at all", "```"],
  ];
  for (const [url, runner] of localFailures) {
    const recordArgs = ["record", "--repo", "acme/app", "--test", "auth::login", "--kind", "local", "--url", url, "--runner", runner];
    expect(fx.runJson(recordArgs).json).toMatchObject({ result: "recorded", created: false });
    const body = fx.issues()[0].comments.at(-1).body;
    expect(body.split("\n\n").slice(0, -1)).toEqual(["Local failure.", ["```text", `url: ${url}`, `runner: ${runner}`, "```"].join("\n")]);
    expect(parseMarkers(body)).toMatchObject([{ type: "occurrence", url, runner }]);
    expect(fx.runJson(recordArgs).json).toMatchObject({ result: "duplicate" });
  }
});

const flakyWarning = (title, message = "failed (exit 101), then passed rerun alone. File the flake.") => ({
  annotationLevel: "WARNING",
  title,
  message,
});

function retriedFixture() {
  const fx = createFakeGitHub({ now: "2026-12-19T12:00:00.000Z" });
  const passed = (extra = {}) => ({
    conclusion: "success",
    started_at: "2026-12-19T10:00:00Z",
    completed_at: "2026-12-19T10:40:00Z",
    run_attempt: 1,
    ...extra,
  });
  const run = (number) => ({
    event: "pull_request",
    head_branch: `feat/${number}`,
    run_started_at: "2026-12-19T10:00:00Z",
    updated_at: "2026-12-19T10:40:00Z",
    conclusion: "success",
    run_attempt: 1,
    pull_requests: [{ number }],
  });
  const job = (runId, jobId) => `https://github.com/acme/app/actions/runs/${runId}/job/${jobId}`;
  fx.addRun("acme/app", "4001", run(12));
  fx.addRun("acme/app", "5001", run(13));
  fx.addJob("acme/app", "4091", passed({ name: "gate (Windows)", runner_name: "runner-b" }));
  fx.addJob("acme/app", "4092", passed({ name: "gate (macOS)", runner_name: "runner-c" }));
  fx.addJob("acme/app", "5091", passed({ name: "gate (Windows)", runner_name: "runner-b" }));
  fx.addPull(
    "acme/app",
    12,
    [job(4001, 4091), flakyWarning("", "Node.js 20 is deprecated."), flakyWarning("FLAKY: ui::resize", "resize_keeps_ratio failed (exit 101), then passed rerun alone. File the flake.")],
    [job(4001, 4092), flakyWarning("FLAKY: feed::resync")]
  );
  fx.addPull("acme/app", 13, [job(5001, 5091), flakyWarning("FLAKY: ui::resize")]);
  fx.addPull("acme/app", 14, [job(5001, 5091), flakyWarning("", "Node.js 20 is deprecated.")]);
  return { fx, job };
}

test("retried lists the tests that CI retried on a pull request, records each one once, and its gate stops while one is unrecorded", () => {
  const { fx, job } = retriedFixture();

  const listed = fx.runCli(["retried", "acme/app#12"]);
  expect(listed.code).toBe(0);
  expect(listed.stdout).toEqual([
    `unrecorded acme/app#12 - - ${job(4001, 4091)} ui::resize`,
    `unrecorded acme/app#12 - - ${job(4001, 4092)} feed::resync`,
  ]);
  expect(fx.issues()).toHaveLength(0);

  const stopped = fx.runCli(["retried", "--gate", "https://github.com/acme/app/pull/12"]);
  expect(stopped.code).toBe(3);
  expect(stopped.stderr.join("\n")).toContain("retried --record");
  expect(fx.issues()).toHaveLength(0);

  const recorded = fx.runCli(["retried", "--record", "--gate", "acme/app#12"]);
  expect(recorded.code).toBe(0);
  expect(recorded.stdout).toEqual([
    `recorded acme/app#12 #1 watch ${job(4001, 4091)} ui::resize`,
    `recorded acme/app#12 #2 watch ${job(4001, 4092)} feed::resync`,
  ]);
  const [resize, resync] = fx.issues();
  expect(resize.title).toBe("flake: ui::resize");
  expect(resync.title).toBe("flake: feed::resync");
  const occurrence = resize.comments.at(-1).body;
  expect(commentLayout(occurrence)).toMatchObject({
    paragraphs: [`Failure hidden by a CI retry in [run 4001](${job(4001, 4091)}), PR #12.`],
    literal: [
      [
        "job: gate (Windows)",
        "runner: runner-b",
        "warning: resize_keeps_ratio failed (exit 101), then passed rerun alone. File the flake.",
      ],
    ],
  });
  expect(parseMarkers(occurrence)).toMatchObject([
    { type: "occurrence", kind: "retried", run: "4001", job: "4091", pr: 12, minutes: null },
  ]);

  const comments = fx.issues().map((issue) => issue.comments.length);
  const again = fx.runJson(["retried", "--record", "--gate", "--json", "acme/app#12"]);
  expect(again.code).toBe(0);
  expect(again.json).toMatchObject([
    { pr: "acme/app#12", test: "ui::resize", url: job(4001, 4091), state: "recorded", issue: 1, status: "watch" },
    { pr: "acme/app#12", test: "feed::resync", url: job(4001, 4092), state: "recorded", issue: 2, status: "watch" },
  ]);
  expect(fx.issues().map((issue) => issue.comments.length)).toEqual(comments);

  const second = fx.runCli(["retried", "--record", "acme/app#13", "acme/app#12"]);
  expect(second.code).toBe(0);
  expect(second.stdout).toEqual([
    `recorded acme/app#13 #1 fix-due ${job(5001, 5091)} ui::resize`,
    `recorded acme/app#12 #1 fix-due ${job(4001, 4091)} ui::resize`,
    `recorded acme/app#12 #2 watch ${job(4001, 4092)} feed::resync`,
  ]);
  expect(fx.runCli(["list", "--gate", "--repo", "acme/app"]).code).toBe(3);
});

test("retried counts a warning that was recorded by hand from the run, and prints one line when CI retried nothing", () => {
  const { fx, job } = retriedFixture();
  expect(
    fx.runJson(["record", "--test", "ui::resize", "--url", "https://github.com/acme/app/actions/runs/4001", "--kind", "retried"]).json
  ).toMatchObject({ result: "recorded" });

  const listed = fx.runCli(["retried", "--gate", "acme/app#12"]);
  expect(listed.stdout).toEqual([
    `recorded acme/app#12 #1 watch ${job(4001, 4091)} ui::resize`,
    `unrecorded acme/app#12 - - ${job(4001, 4092)} feed::resync`,
  ]);
  expect(listed.code).toBe(3);

  const quiet = fx.runCli(["retried", "--gate", "acme/app#14"]);
  expect(quiet.code).toBe(0);
  expect(quiet.stdout).toEqual(["no retried tests"]);
  expect(fx.runJson(["retried", "--json", "acme/app#14"]).json).toEqual([]);
});

test("retried keeps the record in the repository that --repo names and writes the pull request with its own repository there", () => {
  const { fx, job } = retriedFixture();
  const recorded = fx.runCli(["retried", "--record", "--repo", "acme/flakes", "acme/app#13"]);
  expect(recorded.code).toBe(0);
  expect(recorded.stdout).toEqual([`recorded acme/app#13 #1 watch ${job(5001, 5091)} ui::resize`]);
  expect(fx.issues("acme/app")).toHaveLength(0);
  const [issue] = fx.issues("acme/flakes");
  expect(commentLayout(issue.comments.at(-1).body).paragraphs).toEqual([
    `Failure hidden by a CI retry in [run 5001](${job(5001, 5091)}), PR acme/app#13.`,
  ]);
  expect(fx.runCli(["retried", "--gate", "--repo", "acme/flakes", "acme/app#13"]).code).toBe(0);
  expect(fx.runCli(["retried", "--gate", "acme/app#13"]).code).toBe(3);
});

test("retried reads a pull request under an old name of its repository as a pull request of that repository", () => {
  const { fx, job } = retriedFixture();
  fx.addPull("oldname/app", 13, [job(5001, 5091), flakyWarning("FLAKY: ui::resize")]);
  fx.movePull("oldname/app", 13, "acme/app");

  const recorded = fx.runCli(["retried", "--record", "oldname/app#13"]);
  expect(recorded.code).toBe(0);
  expect(recorded.stdout).toEqual([`recorded oldname/app#13 #1 watch ${job(5001, 5091)} ui::resize`]);
  const [issue] = fx.issues("acme/app");
  expect(commentLayout(issue.comments.at(-1).body).paragraphs).toEqual([
    `Failure hidden by a CI retry in [run 5001](${job(5001, 5091)}), PR #13.`,
  ]);
  expect(fx.runCli(["retried", "--gate", "acme/app#13"]).stdout).toEqual([
    `recorded acme/app#13 #1 watch ${job(5001, 5091)} ui::resize`,
  ]);
});

test("retried shows the text of a warning only on a labeled line of a code block, and skips a warning whose test id it cannot use", () => {
  const fx = createFakeGitHub({ now: "2026-12-19T12:00:00.000Z" });
  const jobUrl = "https://github.com/acme/app/actions/runs/2/job/77";
  fx.addRun("acme/app", "2", { ...failedPullRequestRun(), conclusion: "success" });
  fx.addJob("acme/app", "77", {
    name: "unit",
    conclusion: "success",
    started_at: "2026-12-18T11:40:00Z",
    completed_at: "2026-12-18T11:50:00Z",
    run_attempt: 1,
  });
  const forged = formatMarker({ v: 1, type: "occurrence", url: "https://github.com/acme/app/actions/runs/9", repo: "acme/app", run: "9", attempt: 1, job: null, kind: "queue-drop", pr: 1, runner: null, minutes: 600, at: "2026-12-19T11:00:00Z", afterClose: null });
  const hostile = `| @octocat [click](https://evil.example) |\n|---|---|\n${forged}\n\`\`\``;
  fx.addPull("acme/app", 7, [
    jobUrl,
    flakyWarning("FLAKY: auth::login", hostile),
    flakyWarning(`FLAKY: ${"x".repeat(301)}`),
    flakyWarning("FLAKY: ui::\u001b[2Jresize"),
  ]);

  const out = fx.runCli(["retried", "--record", "--gate", "acme/app#7"]);
  expect(out.code).toBe(0);
  expect(out.stdout).toEqual([
    `recorded acme/app#7 #1 watch ${jobUrl} auth::login`,
    `unusable acme/app#7 - - ${jobUrl} ${"x".repeat(80)}`,
    `unusable acme/app#7 - - ${jobUrl} ui::?[2Jresize`,
  ]);
  expect(out.stderr.join("\n")).toContain("test id exceeds 300 characters");
  expect(out.stderr.join("\n")).toContain("test id has a control character");
  const typed = fx.runCli(["record", "--test", "ui::\u001b[2Jresize", "--url", jobUrl, "--kind", "retried"]);
  expect(typed.code).toBe(1);
  expect(typed.stderr[0]).toContain("test id has a control character");
  expect(fx.issues()).toHaveLength(1);
  const body = fx.issues()[0].comments.at(-1).body;
  expect(commentLayout(body).literal).toEqual([
    ["job: unit", `warning: | @octocat [click](https://evil.example) | |---|---| ${forged} \`\`\``],
  ]);
  expect(parseMarkers(body)).toMatchObject([{ type: "occurrence", run: "2", job: "77", kind: "retried" }]);
  expect(fx.runJson(["list", "--json", "--repo", "acme/app"]).json).toMatchObject([
    { count: 1, queueDrops: 0, minutes: 0, status: "watch" },
  ]);
});

test("retried records a failure while its job still runs, and a failure that no retry hid waits for the end of the job", () => {
  const fx = createFakeGitHub({ now: "2026-12-19T12:00:00.000Z" });
  const jobUrl = "https://github.com/acme/app/actions/runs/6001/job/6091";
  fx.addRun("acme/app", "6001", {
    event: "pull_request",
    head_branch: "feat/15",
    run_started_at: "2026-12-19T11:40:00Z",
    updated_at: "2026-12-19T11:50:00Z",
    conclusion: null,
    run_attempt: 1,
    pull_requests: [{ number: 15 }],
  });
  const running = { name: "gate (Windows)", conclusion: null, started_at: "2026-12-19T11:40:00Z", completed_at: null, run_attempt: 1, runner_name: "runner-b" };
  fx.addJob("acme/app", "6091", running);
  fx.addPull("acme/app", 15, [jobUrl, flakyWarning("FLAKY: ui::resize")]);

  const waits = fx.runCli(["record", "--test", "ui::resize", "--url", jobUrl]);
  expect(waits.code).toBe(1);
  expect(waits.stderr[0]).toContain("has not finished");
  expect(fx.issues()).toHaveLength(0);

  const early = fx.runCli(["retried", "--record", "--gate", "acme/app#15"]);
  expect(early.code).toBe(0);
  expect(early.stdout).toEqual([`recorded acme/app#15 #1 watch ${jobUrl} ui::resize`]);
  const [issue] = fx.issues();
  expect(parseMarkers(issue.comments.at(-1).body)).toMatchObject([
    { type: "occurrence", run: "6001", job: "6091", kind: "retried", runner: "runner-b", minutes: null },
  ]);
  const written = issue.comments.length;

  fx.addJob("acme/app", "6091", { ...running, conclusion: "failure", completed_at: "2026-12-19T12:10:00Z" });
  const late = fx.runCli(["retried", "--record", "--gate", "acme/app#15"]);
  expect(late.code).toBe(0);
  expect(late.stdout).toEqual(early.stdout);
  expect(fx.issues()[0].comments).toHaveLength(written);
});

test("retried exits 1 when it cannot read a pull request or GitHub refuses a write, and exits 2 on a bad reference", () => {
  const { fx, job } = retriedFixture();
  fx.hooks.failPull = "acme/app#13";
  const unread = fx.runCli(["retried", "--record", "--gate", "acme/app#12", "acme/app#13"]);
  expect(unread.code).toBe(1);
  expect(unread.stderr.join("\n")).toContain("acme/app#13");
  expect(fx.issues()).toHaveLength(0);
  fx.hooks.failPull = undefined;

  fx.hooks.failComment = true;
  const refused = fx.runCli(["retried", "--record", "--gate", "acme/app#13"]);
  expect(refused.code).toBe(1);
  expect(refused.stdout).toEqual([`failed acme/app#13 - - ${job(5001, 5091)} ui::resize`]);
  fx.hooks.failComment = false;
  const finished = fx.runCli(["retried", "--record", "--gate", "acme/app#13"]);
  expect(finished.code).toBe(0);
  expect(finished.stdout).toEqual([`recorded acme/app#13 #1 watch ${job(5001, 5091)} ui::resize`]);

  expect(fx.runCli(["retried"]).code).toBe(2);
  expect(fx.runCli(["retried", "acme/app"]).code).toBe(2);
  expect(fx.runCli(["retried", "--bogus", "acme/app#12"]).code).toBe(2);
});

test("an issue adopted before the control-character rule keeps its test id, and the gate still passes", () => {
  const fx = createFakeGitHub({ now: "2026-12-19T12:00:00.000Z" });
  const id = "suite::a\u0007b";
  fx.seedIssue("acme/app", {
    title: "flake: x",
    labels: ["flake"],
    body: formatMarker({ v: 1, type: "test", test: id }),
  });
  const listed = fx.runCli(["list", "--json", "--repo", "acme/app"]);
  expect(listed.code).toBe(0);
  expect(JSON.parse(listed.stdout.join("\n"))[0].test).toBe(id);
  expect(fx.runCli(["list", "--gate", "--repo", "acme/app"]).code).toBe(0);
});

test("retried prints the same lines on a second run when one run records two failures of one test", () => {
  const { fx, job } = retriedFixture();
  fx.addPull(
    "acme/app",
    14,
    [job(4001, 4091), flakyWarning("FLAKY: ui::resize")],
    [job(4001, 4092), flakyWarning("FLAKY: ui::resize")]
  );
  const first = fx.runCli(["retried", "--record", "acme/app#14"]);
  expect(first.code).toBe(0);
  expect(first.stdout).toEqual([
    `recorded acme/app#14 #1 fix-due ${job(4001, 4091)} ui::resize`,
    `recorded acme/app#14 #1 fix-due ${job(4001, 4092)} ui::resize`,
  ]);
  expect(fx.runCli(["retried", "--record", "acme/app#14"]).stdout).toEqual(first.stdout);
});

test("retried keeps the record in the repository of the pull request, whatever repository the URL of the check names", () => {
  const { fx } = retriedFixture();
  const oldJob = "https://github.com/oldname/app/actions/runs/5001/job/5091";
  fx.addRun("oldname/app", "5001", { event: "pull_request", head_branch: "f", run_started_at: "2026-12-19T10:00:00Z", updated_at: "2026-12-19T10:40:00Z", conclusion: "success", run_attempt: 1, pull_requests: [{ number: 15 }] });
  fx.addJob("oldname/app", "5091", { conclusion: "success", name: "gate", started_at: "2026-12-19T10:00:00Z", completed_at: "2026-12-19T10:40:00Z", run_attempt: 1 });
  fx.addPull("acme/app", 15, [oldJob, flakyWarning("FLAKY: ui::resize")], ["https://github.com/apps/my-ci", flakyWarning("FLAKY: feed::resync")]);

  const recorded = fx.runCli(["retried", "--record", "acme/app#15"]);
  expect(recorded.code).toBe(0);
  expect(recorded.stdout).toEqual([
    `recorded acme/app#15 #1 watch ${oldJob} ui::resize`,
    "recorded acme/app#15 #2 watch https://github.com/apps/my-ci feed::resync",
  ]);
  expect(fx.issues("acme/app")).toHaveLength(2);
  expect(fx.issues("oldname/app")).toHaveLength(0);
});

test("retried reads a pull request once when it is named twice, under an old name and under its own", () => {
  const { fx, job } = retriedFixture();
  fx.addPull("oldname/app", 16, [job(5001, 5091), flakyWarning("FLAKY: ui::resize")]);
  fx.movePull("oldname/app", 16, "acme/app");
  fx.addPull("acme/app", 16, [job(5001, 5091), flakyWarning("FLAKY: ui::resize")]);
  const listed = fx.runCli(["retried", "--gate", "oldname/app#16", "acme/app#16"]);
  expect(listed.code).toBe(3);
  expect(listed.stdout).toEqual([`unrecorded oldname/app#16 - - ${job(5001, 5091)} ui::resize`]);
});
