import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { sessionHook } from "../hooks/ledger-hook.mjs";
import { isSessionHookOff, readSheetText } from "../lib/model-sheet.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const mandate = readFileSync(
  join(root, "hooks", "session-start-context.md"),
  "utf8",
);
const marker = "[pstack OMP instructions]";
const adapter = `${marker}
A pstack skill's URL is skill://pstack/<name> when OMP's skill list names pstack/<name>, and skill://<name> otherwise; read a file inside it as that URL followed by /<path>. Before following a pstack skill, read skill://poteto-mode/references/omp-tools.md, or skill://pstack/poteto-mode/references/omp-tools.md when the list names pstack/poteto-mode, for OMP tool and model mappings. Resolve every pstack:<name> skill in the following instructions by reading its URL. For example, read skill://poteto-mode for pstack:poteto-mode, or skill://pstack/poteto-mode when the list names pstack/poteto-mode. Do not read pstack skills by their absolute install path, which can sit in a folder the user restricted.`;

function instructions(routed) {
  return routed ? `${adapter}\n${mandate}` : adapter;
}

function routingOff() {
  return isSessionHookOff(
    readSheetText(join(homedir(), ".omp", "pstack-models.md")),
  );
}

async function checkOmpTask(input, cwd) {
  if (!input || typeof input !== "object") return undefined;
  const { checkNativeDispatch } = await import("../hooks/guard-foreign-dispatch.mjs");
  const items = Array.isArray(input.tasks) && input.tasks.length ? input.tasks : [input];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const verdict = checkNativeDispatch({
      session: "omp",
      cwd,
      description: item.description ?? input.description,
      taskName: item.id ?? item.name,
      prompt: item.assignment ?? item.task ?? item.prompt ?? input.context ?? input.prompt,
      subagentType: item.agent ?? input.agent,
      model: item.model ?? input.model,
      toolName: "task",
    });
    if (!verdict.allow) return { block: true, reason: verdict.reason };
  }
  return undefined;
}

export default function pstack(omp) {
  const hook = sessionHook("omp");
  omp.on("before_agent_start", (event, ctx) =>
    hook(
      {
        hookName: "before_agent_start",
        cwd: ctx.cwd,
        sessionManager: ctx.sessionManager,
        isSubagent: ctx.agent?.kind !== "main",
      },
      () => {
        if (event.systemPrompt.some((section) => section.includes(marker)))
          return;
        return {
          systemPrompt: [
            ...event.systemPrompt,
            instructions(ctx.agent.kind === "main" && !routingOff()),
          ],
        };
      },
    ),
  );
  omp.on("tool_call", async (event, ctx) => {
    if (event?.toolName !== "task") return undefined;
    return checkOmpTask(event.input, ctx?.cwd);
  });
}
