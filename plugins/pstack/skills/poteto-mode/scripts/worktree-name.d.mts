type Reference = { pr?: number | string; issue?: number | string };
export function projectId(repo: string, home?: string): string;
export function worktreeName(id: string, suffix: string, ref?: Reference): string;
export function checkoutName(cwd: string, suffix: string, options?: Reference & { description?: string }): string;
