import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { coordinatorCommand } from "../plugins/pstack/skills/coordinator/scripts/lane-agent.mjs";
import { resolveRole } from "../plugins/pstack/skills/poteto-mode/scripts/resolve-models.mjs";

test("a legacy sheet routes coordinators to its strongest choice, never to prose", () => {
  const old = "judgment and prose: opus@high\nstrongest judgment: fable@max";
  expect(resolveRole(old, "coordinators")).toEqual([{ model: "fable", effort: "max" }]);
  expect(resolveRole("judgment and prose: opus", "coordinators", "fable")[0].model).toBe("fable");
});

test("the controller selects the coordinator's harness and exact effort before launching a lane", () => {
  const home = mkdtempSync(join(tmpdir(), "lead-"));
  try {
    const cwd = join(home, "project");
    mkdirSync(join(cwd, ".pstack"), { recursive: true });
    mkdirSync(join(home, ".agents/pstack"), { recursive: true });
    writeFileSync(join(home, ".agents/pstack/models.md"), "coordinators: opus@xhigh");
    const command = session => coordinatorCommand({ cwd, home, env: {}, session });
    expect(command("codex")).toBe("claude --model opus --effort xhigh");
    const project = row => writeFileSync(join(cwd, ".pstack/models.md"), row);
    project("judgment and prose: opus@high\nstrongest judgment: gpt-6.3-astra@max\ncoordinators: gpt-6.3-astra@high");
    for (const session of ["codex", "claude", "pi", "omp", "grok", "agy", "muse", "opencode"]) {
      expect(command(session)).toBe("codex -m gpt-6.3-astra -c model_reasoning_effort=high");
    }
    project("coordinators: auto");
    expect(() => command("codex")).toThrow("--parent-model");
    project("coordinators: opus, sonnet");
    expect(() => command("codex")).toThrow("one model");
  } finally { rmSync(home, { recursive: true, force: true }); }
});
