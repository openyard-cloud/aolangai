import { providerInfo } from "../providers.js";
import { providerOf, type ConnectionState, type ConnectionStatus, type Account } from "../types.js";
import { quotaFromAgyUsage } from "./quota.js";
import { AGENT_NOT_FOUND, AGY_NOT_FOUND, AGY_NOT_LOGGED_IN, CLAUDE_NOT_FOUND, NO_KEY, childEnv } from "../accounts/env.js";
import { cursorProbeEnv } from "./cursor-usage.js";

export interface CheckDeps {
  exec(cmd: string, args: string[], env: Record<string, string>): Promise<{ code: number; stdout: string }>;
  which(cmd: string): string | null;
  /** Asks agy for its quota (`agy /usage`) as this account; `signal` abandons a hung ask. Needed to check a Gemini account. */
  agyUsage?: (a: Account, signal: AbortSignal) => Promise<unknown>;
  /** Asks the account's gateway for its key info (`GET <base>/key/info`); `signal` abandons a hung ask. Needed to check an API gateway account. */
  gatewayUsage?: (a: Account, signal: AbortSignal) => Promise<unknown>;
  /** How long agy (or `agent status`) has to answer. Default 15 s; tests shorten it. */
  limitMs?: number;
}

/** How long agy (its quota) or agent (`agent status`) has to answer a connection check. */
export const CHECK_LIMIT_MS = 15_000;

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
  if (providerOf(account) === "gateway") return checkGateway(account, deps);
  if (cli === "agy") return checkAgy(account, deps);
  if (cli === "agent") return checkCursor(account, deps);
  if (cli === "none") return status("not-installed", `Unknown provider "${providerOf(account)}"`);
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

/**
 * An API gateway account is connected when the gateway answers its key info for the saved key (what a quota poll asks
 * too); the detail is the model. It runs on `claude`, so claude must be installed. Never sends a prompt.
 */
async function checkGateway(account: Account, deps: CheckDeps): Promise<ConnectionStatus> {
  if (!deps.which("claude")) return status("not-installed", CLAUDE_NOT_FOUND);
  if (!deps.gatewayUsage) return status("error", "The gateway usage check is not available");
  const limitMs = deps.limitMs ?? CHECK_LIMIT_MS;
  const ac = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const TIMEOUT = Symbol("timeout");
  try {
    const out = await Promise.race([
      deps.gatewayUsage(account, ac.signal),
      new Promise<typeof TIMEOUT>((resolve) => {
        timer = setTimeout(() => (resolve(TIMEOUT), ac.abort()), limitMs);
      }),
    ]);
    // The limit covers the whole ask, including the Keychain read that comes first.
    if (out === TIMEOUT) return status("error", `The gateway did not answer in ${Math.ceil(limitMs / 1000)} s (reading the key counts too)`);
    const known = typeof out === "object" && out !== null && typeof (out as { info?: unknown }).info === "object" && (out as { info?: unknown }).info !== null && !Array.isArray((out as { info?: unknown }).info);
    return known ? status("connected", account.model) : status("error", "Could not get the gateway's usage");
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return message === NO_KEY ? status("not-logged-in", NO_KEY) : status("error", message);
  } finally {
    clearTimeout(timer);
    ac.abort(); // harmless once the ask is over
  }
}

/** A Gemini account is connected when agy answers its quota with numbers: agy has no login probe of its own. */
async function checkAgy(account: Account, deps: CheckDeps): Promise<ConnectionStatus> {
  if (!deps.which("agy")) return status("not-installed", AGY_NOT_FOUND);
  if (!deps.agyUsage) return status("error", "The agy quota check is not available");
  const limitMs = deps.limitMs ?? CHECK_LIMIT_MS;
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

/**
 * A Cursor account is connected when `agent status --format json` says it is logged in. The answer is untrusted and
 * carries the owner's e-mail and name: only the login state is read from it, nothing else is kept.
 */
async function checkCursor(account: Account, deps: CheckDeps): Promise<ConnectionStatus> {
  const agent = deps.which("agent");
  if (!agent) return status("not-installed", AGENT_NOT_FOUND);
  const limitMs = deps.limitMs ?? CHECK_LIMIT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const TIMEOUT = Symbol("timeout");
  try {
    const out = await Promise.race([
      deps.exec(agent, ["status", "--format", "json"], cursorProbeEnv(process.env, account)),
      new Promise<typeof TIMEOUT>((resolve) => (timer = setTimeout(() => resolve(TIMEOUT), limitMs))),
    ]);
    if (out === TIMEOUT) return status("error", `agent status did not answer in ${Math.round(limitMs / 1000)} s`);
    const state = agentLogin(out.stdout);
    return state === "connected" ? status("connected", "Cursor") : state === "not-logged-in" ? status("not-logged-in") : status("error", "Could not read the output of agent status");
  } catch (e) {
    return status("error", e instanceof Error ? e.message : String(e));
  } finally {
    clearTimeout(timer);
  }
}

/** The login state in what `agent status` printed: its JSON (`isAuthenticated`), else its text form. */
function agentLogin(stdout: string): "connected" | "not-logged-in" | undefined {
  try {
    const parsed = JSON.parse(stdout) as unknown;
    const auth = typeof parsed === "object" && parsed !== null ? (parsed as { isAuthenticated?: unknown }).isAuthenticated : undefined;
    if (auth === true) return "connected";
    if (auth === false) return "not-logged-in";
    return undefined;
  } catch {
    if (/\bnot logged in\b/i.test(stdout)) return "not-logged-in";
    if (/\u2713\s*logged in\b|\blogged in as\b/i.test(stdout)) return "connected";
    return undefined;
  }
}
