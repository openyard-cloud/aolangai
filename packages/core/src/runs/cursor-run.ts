import { NEST_ENV, childEnv } from "../accounts/env.js";
import type { ClaudeRunRequest } from "./claude-run.js";
import { createCursorStreamReader } from "./cursor-stream.js";
import { superviseProcess, type WorkerOutcome } from "./supervise.js";

export type CursorRunRequest = Omit<ClaudeRunRequest, "claudePath"> & { agentPath: string };

/** Variables that point `agent` at another login or endpoint than the account's own. */
export const CURSOR_KEY_VARS = ["CLAUDE_CONFIG_DIR", "CURSOR_API_KEY", "GROK_BUILD_API_KEY", "CURSOR_API_ENDPOINT"];

/**
 * argv after the executable; the prompt is NOT in argv (it goes to stdin). Shell commands run only as far as the
 * rules in ~/.cursor/cli-config.json allow: never --force, --yolo or --approve-mcps.
 */
export function cursorArgs(r: Pick<ClaudeRunRequest, "account" | "resume" | "readOnly">): string[] {
  const args = ["-p", "--output-format", "stream-json", "--trust"];
  if (r.account.model) args.push("--model", r.account.model);
  if (r.resume) args.push("--resume", r.resume);
  if (r.readOnly) args.push("--mode", "plan");
  return args;
}

/** `childEnv` without CLAUDE_CONFIG_DIR and the Cursor key variables (agent keeps its own login) plus this run's id, so the worker cannot dispatch. */
export function cursorEnv(base: NodeJS.ProcessEnv, account: CursorRunRequest["account"], runId: number): Record<string, string> {
  const env = childEnv(base, account);
  for (const k of CURSOR_KEY_VARS) delete env[k];
  return { ...env, [NEST_ENV]: String(runId) };
}

/** Runs `agent` for one account in one folder. Never rejects: every failure is a `failed` outcome. */
export async function runCursor(r: CursorRunRequest): Promise<WorkerOutcome> {
  try {
    if (r.signal?.aborted) return { kind: "stopped" };
    return await superviseProcess(
      { exe: r.agentPath, args: cursorArgs(r), env: cursorEnv(process.env, r.account, r.runId), stdin: r.prompt, label: "agent" },
      createCursorStreamReader(r.onEvent),
      r,
    );
  } catch (e) {
    return { kind: "failed", error: `Could not run the agent command: ${e instanceof Error ? e.message : String(e)}` };
  }
}
