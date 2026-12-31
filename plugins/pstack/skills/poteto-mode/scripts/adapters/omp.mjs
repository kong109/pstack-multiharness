import { homedir } from "node:os";
import { join } from "node:path";
import { sessions } from "./pi.mjs";

export const id = "omp";
export const capabilities = {
  input: true,
  output: true,
  cacheRead: true,
  cacheWrite: true,
  effort: true,
  toolCalls: true,
  subagents: false,
  incremental: true,
};

export function locateSessions(options = {}) {
  const { home = homedir(), env = process.env } = options;
  const root = join(home, ".omp");
  const profile = env.OMP_PROFILE
    ? join(root, "profiles", env.OMP_PROFILE)
    : root;
  return sessions(env.OMP_AGENT_DIR || join(profile, "agent"), options);
}

export { parseIncremental } from "./pi.mjs";
