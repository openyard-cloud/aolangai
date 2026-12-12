import { NEST_ENV, childEnv } from "../accounts/env.js";
import { createAgyStreamReader } from "./agy-stream.js";
import type { ClaudeRunRequest } from "./claude-run.js";
import { superviseProcess, type WorkerOutcome } from "./supervise.js";

export const DEFAULT_AGY_MODE = "accept-edits"; // edits allowed, shell only by permissions.allow in agy's settings.json
export const READ_ONLY_AGY_MODE = "plan";

export type AgyRunRequest = Omit<ClaudeRunRequest, "claudePath"> & { agyPath: string };

/** argv after the executable; the prompt is NOT in argv (it goes to stdin as one stream-json line). */
export function agyArgs(r: Pick<ClaudeRunRequest, "account" | "resume" | "readOnly">): string[] {
  const args = ["--input-format", "stream-json", "--output-format", "stream-json", "-p", ""];
  args.push("--mode", r.readOnly ? READ_ONLY_AGY_MODE : r.account.permissionMode || DEFAULT_AGY_MODE);
  if (r.account.model) args.push("--model", r.account.model);
  if (r.resume) args.push("--conversation", r.resume);
  return args;
}

/** `childEnv` without CLAUDE_CONFIG_DIR (agy keeps its own login) plus this run's id, so the worker cannot dispatch. */
export function agyEnv(base: NodeJS.ProcessEnv, account: AgyRunRequest["account"], runId: number): Record<string, string> {
  const env = childEnv(base, account);
  delete env.CLAUDE_CONFIG_DIR;
  return { ...env, [NEST_ENV]: String(runId) };
}

/** Runs `agy` for one account in one folder. Never rejects: every failure is a `failed` outcome. */
export async function runAgy(r: AgyRunRequest): Promise<WorkerOutcome> {
  try {
    if (r.signal?.aborted) return { kind: "stopped" };
    return await superviseProcess(
      {
        exe: r.agyPath,
        args: agyArgs(r),
        env: agyEnv(process.env, r.account, r.runId),
        stdin: JSON.stringify({ event: "user", message: { content: r.prompt } }) + "\n",
        label: "agy",
      },
      createAgyStreamReader(r.onEvent),
      r,
    );
  } catch (e) {
    return { kind: "failed", error: `Could not run the agy command: ${e instanceof Error ? e.message : String(e)}` };
  }
}
