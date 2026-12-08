import { providerInfo } from "../providers.js";
import { type ConnectionState, type ConnectionStatus, type Account } from "../types.js";
import { quotaFromAgyUsage } from "./quota.js";
import { AGY_NOT_FOUND, AGY_NOT_LOGGED_IN, CLAUDE_NOT_FOUND, childEnv } from "../accounts/env.js";

export interface CheckDeps {
  exec(cmd: string, args: string[], env: Record<string, string>): Promise<{ code: number; stdout: string }>;
  which(cmd: string): string | null;
  /** Asks agy for its quota (`agy /usage`) as this account; `signal` abandons a hung ask. Needed to check a Gemini account. */
  agyUsage?: (a: Account, signal: AbortSignal) => Promise<unknown>;
  /** How long agy has to answer. Default 15 s; tests shorten it. */
  limitMs?: number;
}

/** How long agy has to answer a connection check. */
export const AGY_CHECK_LIMIT_MS = 15_000;

const status = (state: ConnectionState, detail?: string): ConnectionStatus => ({ state, ...(detail ? { detail } : {}), checkedAt: Date.now() });

/**
 * The connection to store after a check. `claude auth status` sees the login but not whether Claude lets Claude Code
 * use the plan, so a check that says connected, or that failed, keeps a no-plan mark (a good quota answer clears it).
 * Logged out or no claude at all replaces it: those are true whatever the plan.
 */
export function mergeChecked(prev: ConnectionStatus | undefined, checked: ConnectionStatus): ConnectionStatus {
  return prev?.state === "no-plan" && (checked.state === "connected" || checked.state === "error") ? prev : checked;
}

/** Checks whether an account can run, without ever sending a prompt to a model. */
export async function checkAccount(account: Account, deps: CheckDeps): Promise<ConnectionStatus> {
  const { cli } = providerInfo(account);
  if (cli === "agy") return checkAgy(account, deps);
  if (cli === "agent") return status("error", "Cursor is not supported yet");
  const claude = deps.which("claude");
  if (!claude) return status("not-installed", CLAUDE_NOT_FOUND);
  const env = childEnv(process.env, account);
  try {
    const { stdout } = await deps.exec(claude, ["auth", "status", "--json"], env);
    const parsed = JSON.parse(stdout) as { loggedIn?: unknown; subscriptionType?: unknown };
    if (parsed.loggedIn === true) return status("connected", typeof parsed.subscriptionType === "string" ? parsed.subscriptionType : undefined);
    if (parsed.loggedIn === false) return status("not-logged-in");
    return status("error", "Could not read the output of claude auth status");
  } catch (e) {
    return status("error", e instanceof SyntaxError ? "Could not read the output of claude auth status" : e instanceof Error ? e.message : String(e));
  }
}

/** A Gemini account is connected when agy answers its quota with numbers: agy has no login probe of its own. */
async function checkAgy(account: Account, deps: CheckDeps): Promise<ConnectionStatus> {
  if (!deps.which("agy")) return status("not-installed", AGY_NOT_FOUND);
  if (!deps.agyUsage) return status("error", "The agy quota check is not available");
  const limitMs = deps.limitMs ?? AGY_CHECK_LIMIT_MS;
  const ac = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const TIMEOUT = Symbol("timeout");
  try {
    const out = await Promise.race([
      deps.agyUsage(account, ac.signal),
      new Promise<typeof TIMEOUT>((resolve) => {
        // Resolve first: aborting makes the real fetcher reject at once, and the race must see the timeout.
        timer = setTimeout(() => (resolve(TIMEOUT), ac.abort()), limitMs);
      }),
    ]);
    if (out === TIMEOUT) return status("error", `agy did not answer in ${Math.round(limitMs / 1000)} s (not logged in? Run agy in Terminal to log in)`);
    return quotaFromAgyUsage(out) ? status("connected", "Gemini") : status("error", "agy gave no quota numbers (not logged in?)");
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return message === AGY_NOT_LOGGED_IN ? status("not-logged-in") : status("error", message);
  } finally {
    clearTimeout(timer);
    ac.abort(); // harmless once the ask is over
  }
}
