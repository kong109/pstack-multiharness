import { isDeepStrictEqual } from "node:util";
import { code, PLUGIN } from "../plugin.mjs";
import { OFF_CASES, panelSkills, READ_SHEET_SH, roleSkills, SESSION_START_SH, tierRoles, WINDOWS_OFF_CASES } from "./shared.mjs";

const agyScript = "hooks/session-start.sh";
const agyGuardScript = "hooks/guard-foreign-dispatch.mjs";
// sh treats the fallback as a comment. cmd suppresses the launch error and
// reaches Git, which adds its bundled sh to PATH on Windows. An explicit Git
// directory keeps a shell alias in the plugin root, even inside a checkout.
// The alias's ! needs cmd's default of delayed expansion off.
const agyUnixCommand = `./${agyScript} agy`;
const agyCommand = `${agyUnixCommand} # 2>NUL || git --git-dir=.git -c alias.pstack-session-start=!sh pstack-session-start ${agyUnixCommand}`;
const agyGuardCommand = `node ./${agyGuardScript} agy # 2>NUL || node ${agyGuardScript} agy`;
export const AGY_HOOKS = {
  "pstack-routing": {
    SessionStart: [{ type: "command", command: agyCommand }],
    PreToolUse: [
      {
        matcher: "invoke_subagent",
        hooks: [{ type: "command", command: agyGuardCommand }],
      },
    ],
  },
};

export function validateAgyManifest(manifest, { claude, read, statOf, checkExecutable = true, exclude = [] }) {
  if (!exclude.includes("agents")) {
    throw new Error('installer/lib/harnesses.mjs: agy layout must exclude top-level "agents"');
  }
  const at = `${PLUGIN}/.antigravity-plugin/plugin.json`;
  if (manifest.name !== claude.name) throw new Error(`${at}: name "${manifest.name}" != Claude Code manifest name "${claude.name}"`);
  if (manifest.logo && !statOf(manifest.logo)?.isFile()) throw new Error(`${at}: ${manifest.logo} is not a file in the plugin`);
  const hooksFile = `${PLUGIN}/hooks.json`;
  if (!isDeepStrictEqual(JSON.parse(read(hooksFile)), AGY_HOOKS)) {
    throw new Error(`${hooksFile}: expected pstack-routing.SessionStart and PreToolUse hooks`);
  }
  const script = statOf(agyScript);
  if (!script?.isFile()) throw new Error(`${hooksFile}: ${agyScript} is not a file in the plugin`);
  if (checkExecutable && !(script.mode & 0o111)) throw new Error(`${hooksFile}: ${agyScript} is not executable`);
  if (!statOf(agyGuardScript)?.isFile()) throw new Error(`${hooksFile}: ${agyGuardScript} is not a file in the plugin`);
  for (const rel of [manifest.logo, "hooks.json", agyScript, agyGuardScript].filter(Boolean)) {
    const top = rel.split("/")[0];
    if (exclude.includes(top)) {
      throw new Error(`${at}: required path "${rel}" sits under excluded top-level entry "${top}"`);
    }
  }
}

export function agyModelNamesSection(models) {
  return (
    "Skills name Claude Code model aliases in their Models sections. Those aliases do not resolve on Antigravity (`agy`). " +
    "Antigravity's `invoke_subagent` `Model` parameter accepts only the tier values `inherit` (the default, which uses " +
    "the parent session's active model), `flash_lite`, `flash`, and `pro`. It does not accept specific models such as " +
    "Gemini 4 Argon, Carbon, or Neon, nor other model families. Passing `pro`, `flash`, or `flash_lite` routes " +
    "subagents to fixed tier models instead of the parent session's active model.\n\n" +
    "- The model sheet is `~/.gemini/config/pstack-models.md`. It sits behind Antigravity's system protection boundary, " +
    "so outside `/setup-pstack`, do not read or write it directly from agent file tools. The plugin's `SessionStart` " +
    "hook reads it and appends valid native tier lines to the session context (without a reasoning effort, which " +
    "`invoke_subagent` does not take), followed by any role whose line it ignored. To resolve project `.pstack/models.md`, " +
    "foreign-harness entries, or specific Antigravity model IDs, run `node /path/to/poteto-mode/scripts/resolve-models.mjs " +
    "--session agy --active \"<role>\" \"<the skill's default models>\"` via `run_command`.\n" +
    "- An entry with a `harness` cannot run through `invoke_subagent`. That includes `harness: \"agy\"`, whose specific " +
    "model the tool cannot select. Launch it through [foreign-harness](foreign-harness.md), which starts that harness " +
    "with the entry's model and effort in its own pane. Never run it on another model.\n" +
    `- An entry with no \`harness\` runs here (except as foreign-harness's first route says for Rex lane \`write\` workers). ` +
    `When no saved tier override is present for a role-model skill (${roleSkills(models).map(code).join(", ")}), ` +
    "omit `Model` (equivalent to `inherit`) so subagents run on the parent session's active model. Do not run " +
    "`setup-pstack` just because no sheet is injected, and do not pass `pro`, `flash`, or `flash_lite` unless a " +
    "saved role line or the user explicitly asks for that tier.\n" +
    "- Pass a saved native tier as `Model` on `invoke_subagent`. For `inherit`, `inherit-parent`, or `auto`, omit `Model`.\n" +
    `- Roles that default to the worker model (${tierRoles(models, "worker")}) or strongest model (${tierRoles(models, "strongest")}): ` +
    "use the resolved entry (through foreign-harness when it carries a `harness`), or omit `Model` (`inherit`) unless the user configured an explicit tier override.\n" +
    `- Diverse-model panels (${panelSkills(models)}): the adversarial signal comes from model diversity. ` +
    "When the resolved panel has entries with a `harness`, launch each through [foreign-harness](foreign-harness.md) so the panel uses distinct models. " +
    "Native `invoke_subagent` cannot select distinct model families or specific Gemini 4 models. " +
    "Do not fan out across `pro`, `flash`, and `flash_lite` to simulate diversity unless the user configured those " +
    "tiers in the sheet: keep a native panel on the parent model (omit `Model`) and report that model diversity was not " +
    "established.\n\n" +
    "`/setup-pstack` prints or updates the sheet when the user asks to configure explicit tier overrides or turn off " +
    "the `SessionStart` hook. Antigravity accepts `flash_lite`; the Copilot sheet checker rejects underscores " +
    "in model IDs and does not apply to Antigravity."
  );
}

export default {
  id: "agy",
  install: "agy",
  name: "Antigravity",
  routing: "hook",
  envOptOut: "if-forwarded",
  mapping: "agy-tools.md",
  modelNames: agyModelNamesSection,
  windowsHook: { form: "polyglot", file: "hooks.json" },
  sheetReaders: [
    {
      file: SESSION_START_SH,
      through: [READ_SHEET_SH, `${PLUGIN}/hooks/agy-context.awk`],
      cases: "tests/session-hook.test.mjs",
      windowsCases: "tests/session-hook-windows.test.mjs",
    },
  ],
  reflect: {
    unknown:
      "agy-tools.md's reflect row names no destination; its general sentence that project skills load from `.agents/skills/` " +
      "(or `.claude/skills/` when registered) does not say where reflect's copy goes",
  },
  sessionHookOff: { form: "keeps-roles", cases: OFF_CASES, windowsCases: WINDOWS_OFF_CASES },
  wakeUp: [
    {
      when: "any session",
      answer: "unknown",
      why: "agy-tools.md does not say whether the `schedule` tool's `Prompt` runs in this session",
      stated: "so count the session as unable to wake itself",
    },
  ],
  skillPreambles: true,
  manifest: `${PLUGIN}/.antigravity-plugin/plugin.json`,
  configureInstall(profile) {
    return {
      validate: ({ manifest, read, statOf, checkExecutable }) =>
        validateAgyManifest(manifest, {
          claude: JSON.parse(read(`${PLUGIN}/.claude-plugin/plugin.json`)),
          read, statOf, checkExecutable, exclude: profile?.layout?.exclude,
        }),
    };
  },
  hookSources: () => ["hooks.json"],
};
