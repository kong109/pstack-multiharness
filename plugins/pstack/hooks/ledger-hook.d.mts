interface HookOptions {
  hookName: string;
  hookEvent?: string;
  cwd?: string;
  sessionManager?: {
    getSessionId(): string;
    getSessionFile?(): string | undefined;
  };
}

export function sessionHook(harness: string): (
  options: HookOptions,
  callback: () => Promise<void>,
) => Promise<void> | void;
