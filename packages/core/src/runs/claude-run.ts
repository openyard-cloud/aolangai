import { NEST_ENV, childEnv } from "../accounts/env.js";
import { providerOf, type Account } from "../types.js";
import { createStreamReader } from "./claude-stream.js";
import { superviseProcess, type SuperviseOptions } from "./supervise.js";

export const DEFAULT_PERMISSION_MODE = "acceptEdits"; // edits allowed, shell only by the account's settings.json rules
export const READ_ONLY_ARGS = ["--disallowedTools", "Edit Write NotebookEdit Bash"]; // one argv element for the tool list
export { NEST_ENV };

export interface ClaudeRunRequest extends SuperviseOptions {
  claudePath: string;
  account: Account;
  prompt: string;
  runId: number;
  resume?: string;
  readOnly?: boolean;
  /** Added to the worker's environment after `childEnv`, so these win (an API gateway account's URL, key and model). Never logged. */
  extraEnv?: Record<string, string>;
  onEvent?(e: { kind: "tool" | "text"; text: string }): void;
}

export type ClaudeOutcome =
  | { kind: "done"; result: string; sessionId: string; denials: string[]; inputTokens?: number; outputTokens?: number; contextTokens?: number }
  | { kind: "limited"; message: string; sessionId?: string }
  | { kind: "failed"; error: string; sessionId?: string }
  | { kind: "stopped"; sessionId?: string };

export { CLOSE_GRACE_MS, KILL_GRACE_MS, decideOutcome, foreignLoginMessage, timeoutMessage, type OutcomeFacts } from "./supervise.js";

/** argv after the executable; the prompt is NOT in argv (it goes to stdin). */
export function claudeArgs(r: Pick<ClaudeRunRequest, "account" | "resume" | "readOnly">): string[] {
  const args = ["-p", "--output-format", "stream-json", "--verbose"];
  if (r.resume) args.push("--resume", r.resume);
  if (r.account.model) args.push("--model", r.account.model);
  if (r.readOnly) args.push(...READ_ONLY_ARGS);
  else args.push("--permission-mode", r.account.permissionMode || DEFAULT_PERMISSION_MODE);
  return args;
}

/** `childEnv` plus this run's id, which also tells the worker it must not dispatch, plus `extra` (which wins). */
export function claudeEnv(base: NodeJS.ProcessEnv, account: Account, runId: number, extra?: Record<string, string>): Record<string, string> {
  return { ...childEnv(base, account), [NEST_ENV]: String(runId), ...extra };
}

/** Runs `claude -p` for one account in one folder. Never rejects: every failure is a `failed` outcome. */
export async function runClaude(r: ClaudeRunRequest): Promise<ClaudeOutcome> {
  try {
    if (r.signal?.aborted) return { kind: "stopped" };
    return await superviseProcess(
      { exe: r.claudePath, args: claudeArgs(r), env: claudeEnv(process.env, r.account, r.runId, r.extraEnv), stdin: r.prompt, label: "claude" },
      createStreamReader(r.onEvent, { gateway: providerOf(r.account) === "gateway" }),
      r,
    );
  } catch (e) {
    return { kind: "failed", error: `Could not run the claude command: ${e instanceof Error ? e.message : String(e)}` };
  }
}

