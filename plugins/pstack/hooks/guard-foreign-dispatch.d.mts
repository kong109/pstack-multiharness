export interface DispatchCheckInput {
  session: string;
  cwd?: string;
  description?: string;
  role?: string;
  taskName?: string;
  prompt?: string;
  subagentType?: string;
  model?: string;
  toolName?: string;
  piAliases?: ReadonlyMap<string, string> | ReadonlySet<string>;
  sheetText?: string;
  sheetPath?: string;
  env?: NodeJS.ProcessEnv;
  home?: string;
}

export interface DispatchVerdict {
  allow: boolean;
  role?: string | null;
  sheetPath?: string;
  resolved?: Array<{ harness?: string; model: string | null; effort: string | null }>;
  reason?: string;
}

export function extractRole(input?: {
  description?: string;
  role?: string;
  taskName?: string;
  prompt?: string;
  subagentType?: string;
}): string | null;

export function checkNativeDispatch(input?: DispatchCheckInput): DispatchVerdict;

export function evaluateHookPayload(
  runtime: string,
  payload: unknown,
  options?: { env?: NodeJS.ProcessEnv; home?: string },
): DispatchVerdict;
