import { expect, test } from "bun:test";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const scripts = fileURLToPath(new URL("../plugins/pstack/skills/align-intent/scripts/", import.meta.url));
const run = promisify(execFile);
const question = id => ({ id, title: id, status: "open", options: [{ id: "A", label: "Keep" }] });

async function interview(check) {
  const dir = mkdtempSync(join(tmpdir(), "pstack-align-"));
  const questions = Array.from({ length: 6 }, (_, i) => question("Q" + (i + 1)));
  writeFileSync(join(dir, "state.json"), JSON.stringify({ version: 1, questions, lastProcessedSeq: 0 }));
  const server = spawn("node", [join(scripts, "grill-server.mjs"), "--dir", dir, "--port", "0"]);
  const stopped = once(server, "exit");
  try {
    const [ready] = await once(server.stdout, "data");
    const url = ready.toString().trim().split(" ")[1];
    const state = async () => (await fetch(url + "api/state")).json();
    async function post(path, body, expected = 200) {
      const result = await fetch(url + "api/" + path, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Align-Intent": "agent" },
        body: JSON.stringify(body),
      });
      expect(result.status).toBe(expected);
      return result.json();
    }
    async function wait(after, timeout = 2) {
      const args = [join(scripts, "wait-answer.mjs"), "--dir", dir, "--after", String(after), "--timeout", String(timeout)];
      const { stdout } = await run("node", args);
      return JSON.parse(stdout);
    }
    const answer = (questionId, comment) => post("answer", { questionId, choiceId: "A", comment });
    const process = (entry, edit, status) => post("process", { seq: entry.seq, questionId: entry.questionId, ...edit }, status);
    await check({ state, post, wait, answer, process });
  } finally {
    server.kill();
    await stopped;
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the live waiter survives renewal, a six-card burst, follow-ups and changes during chat sign-off", async () => {
  await interview(async ({ state, wait, answer, process }) => {
    await expect(wait(0, 0.05)).rejects.toMatchObject({ code: 124 });
    const renewed = wait(0);
    await answer("Q1");
    const first = await renewed;
    expect(first.lastSeq).toBe(1);
    await process(first.received[0], { agentResolution: "Keep", followUps: [question("Q7")] });
    const early = await state();
    expect(early.questions[0].status).toBe("settled");
    expect(early.questions[1].status).toBe("open");
    expect(early.questions[6]).toMatchObject({ parentQuestionId: "Q1", round: 2, status: "open" });

    await Promise.all(["Q2", "Q3", "Q4", "Q5", "Q6"].map(id => answer(id, "note " + id)));
    const batch = await wait(early.lastProcessedSeq);
    expect(batch.received.map(e => e.seq)).toEqual([2, 3, 4, 5, 6]);
    await process(batch.received[1], { agentResolution: "Too soon" }, 409);
    await process(batch.received[0], { agentResolution: "Keep" });
    const partial = await state();
    expect(partial).toMatchObject({ lastProcessedSeq: 2, lastSubmittedSeq: 6, agentStatus: "processing" });
    const remaining = await wait(partial.lastProcessedSeq);
    expect(remaining.received.map(e => e.seq)).toEqual([3, 4, 5, 6]);
    await Promise.all([answer("Q7"), process(remaining.received[0], { agentResolution: "Keep" })]);
    for (const entry of remaining.received.slice(1)) await process(entry, { agentResolution: "Keep" });
    const next = await wait(remaining.lastSeq);
    expect(next.received.map(e => e.seq)).toEqual([7]);
    await process(next.received[0], { agentResolution: "Keep" });
    const review = await state();
    expect(review.agentStatus).toBe("awaiting-confirmation");
    expect(review.questions.every(q => q.status === "settled")).toBe(true);
    for (const q of review.questions.slice(1, 6)) expect(q.userAnswer.comment).toBe("note " + q.id);
    await expect(wait(review.lastProcessedSeq, 0.05)).rejects.toMatchObject({ code: 124 });
    await answer("Q1", "One more change");
    expect((await wait(7)).lastSeq).toBe(8);
    expect((await state()).agentStatus).toBe("processing");
  });
});

test("Clarify supersedes an in-flight answer, reopens its card and preserves later submissions", async () => {
  await interview(async ({ state, wait, answer, process, post }) => {
    await answer("Q1");
    const [first] = (await wait(0)).received;
    await post("clarify", { questionId: "Q1", comment: "Which workspace?", previewedChoiceId: "A" });
    const stale = await process(first, { agentResolution: "Obsolete", followUps: [question("stale")] });
    expect(stale).toMatchObject({ superseded: true, lastProcessedSeq: 1 });
    const [clarify] = (await wait(1)).received;
    await answer("Q2", "still here");
    await process(clarify, { revision: {} }, 409);
    expect((await state()).lastProcessedSeq).toBe(1);
    await process(clarify, { revision: { plain: "Only this workspace.", revisionNote: "Clarified scope" } });
    const page = await state();
    expect(page.questions).toHaveLength(6);
    const [revised, other] = page.questions;
    expect(revised).toMatchObject({ status: "open", plain: "Only this workspace.", revisionNote: "Clarified scope" });
    expect(revised.clarificationHistory[0].comment).toBe("Which workspace?");
    expect(revised.userAnswer).toBeUndefined();
    expect(revised.clarificationRequest).toBeUndefined();
    expect(other).toMatchObject({ status: "submitted", userAnswer: { comment: "still here" } });
    expect((await wait(page.lastProcessedSeq)).received[0].questionId).toBe("Q2");
    await process(clarify, { revision: { revisionNote: "duplicate" } }, 409);
  });
});
