import { spawn } from "node:child_process";
import fs from "node:fs";
import { AGY_NOT_LOGGED_IN, childEnv } from "../accounts/env.js";
import { providerInfo, providerInfoOf } from "../providers.js";
import { providerOf, type Account, type Provider } from "../types.js";
import type { UsageFetch } from "./usage-fetcher.js";

export const AGY_USAGE_ARGS = ["--output-format", "json", "-p", "/usage"];
/** After SIGTERM, how long before the whole process group gets SIGKILL. */
const KILL_GRACE_MS = 1_000;
const STDOUT_CAP = 1_000_000;
const STDERR_SHOWN = 300;
/** What agy prints on stderr when it wants a login; it then waits (about 60 s) for one. */
const LOGIN_WANTED = /authentication required/i;
const LOGIN_WANTED_LEN = "Authentication required".length;

export interface AgyUsageFetcherOptions {
  /** The installed `agy` CLI. */
  agyPath: string;
  /** An empty folder the app owns; never a project folder. */
  cwd: string;
}

/**
 * Asks agy for the weekly quota (`agy --output-format json -p /usage`): no prompt reaches a model. The process runs in
 * its own group (agy starts MCP servers as children), so an abort reaches all of it: SIGTERM, then SIGKILL after 1 s.
 * The answer is untrusted JSON. Rejects with a short reason on a failed start, a non-zero exit or unreadable output.
 */
export function createAgyUsageFetcher(o: AgyUsageFetcherOptions): UsageFetch {
  return (account, signal) =>
    new Promise((resolve, reject) => {
      const cancelled = () => new Error("The quota check was cancelled");
      if (signal.aborted) return reject(cancelled());
      fs.mkdirSync(o.cwd, { recursive: true });
      const env = childEnv(process.env, account);
      delete env.CLAUDE_CONFIG_DIR; // agy keeps its own login
      const child = spawn(o.agyPath, AGY_USAGE_ARGS, { cwd: o.cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });

      let out = "";
      let err = "";
      let stopped = false;
      let killTimer: NodeJS.Timeout | undefined;
      const killGroup = (sig: NodeJS.Signals) => {
        try {
          if (child.pid) process.kill(-child.pid, sig);
          else child.kill(sig);
        } catch {
          try { child.kill(sig); } catch { /* already gone */ }
        }
      };
      // Stops agy (its whole group) and rejects with `why`.
      const stop = (why: Error) => {
        if (stopped) return;
        stopped = true;
        killGroup("SIGTERM");
        killTimer = setTimeout(() => killGroup("SIGKILL"), KILL_GRACE_MS);
        reject(why);
      };
      const onAbort = () => stop(cancelled());
      const end = () => {
        signal.removeEventListener("abort", onAbort);
        clearTimeout(killTimer);
        if (stopped) killGroup("SIGKILL"); // stragglers of the group that ignored SIGTERM
      };

      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (c: string) => {
        if (out.length < STDOUT_CAP) out += c;
      });
      child.stderr.setEncoding("utf8");
      let seen = ""; // the end of stderr so far, to find the login text even when two chunks split it
      child.stderr.on("data", (c: string) => {
        err = (err + c).slice(-STDERR_SHOWN);
        seen = (seen + c).slice(-(c.length + LOGIN_WANTED_LEN));
        if (LOGIN_WANTED.test(seen)) stop(new Error(AGY_NOT_LOGGED_IN));
      });
      child.stdout.on("error", () => {});
      child.stderr.on("error", () => {});
      child.on("error", (e) => {
        end();
        reject(e);
      });
      child.on("close", (code, sig) => {
        end();
        if (stopped) return;
        if (code !== 0) return reject(new Error(authFailed(out) ? AGY_NOT_LOGGED_IN : err.trim() || (code === null ? `agy was stopped by signal ${sig ?? "unknown"}` : `agy exited with code ${code}`)));
        try {
          resolve(JSON.parse(out));
        } catch {
          reject(new Error("Could not read the output of agy /usage"));
        }
      });
      signal.addEventListener("abort", onAbort, { once: true });
    });
}

/** Whether agy's JSON result is an error about authentication (what it prints once a login wait is stopped). */
function authFailed(out: string): boolean {
  try {
    const error = (JSON.parse(out) as { error?: unknown } | null)?.error;
    return typeof error === "string" && /authentication/i.test(error);
  } catch {
    return false;
  }
}

/** A quota ask that also says which providers it can ask about (the poller skips the others). */
export type ProviderFetch = UsageFetch & { has(provider: Provider): boolean };

/**
 * Whether this ask can be made for the account: false only when the fetch says (`has`) it has no ask for the account's
 * provider. A plain fetch (no `has`) asks them all. Every caller that picks accounts to ask goes through this.
 */
export const canAsk = (fetch: UsageFetch, account: Pick<Account, "provider">): boolean =>
  (fetch as { has?: (p: Provider) => boolean }).has?.(providerOf(account)) !== false;

/** One quota ask for every account: each goes to the CLI of its provider; a CLI that is not installed rejects by name. */
export function createProviderFetch(f: { claude?: UsageFetch; agy?: UsageFetch; agent?: UsageFetch; gateway?: UsageFetch }): ProviderFetch {
  // An API gateway account runs on `claude`, but its quota is not Claude Code's: it has its own ask or none (never the claude one).
  const askOf = (provider: string): UsageFetch | undefined => {
    const { cli } = providerInfoOf(provider);
    return provider === "gateway" ? f.gateway : cli === "none" ? undefined : f[cli];
  };
  const fetch: UsageFetch = (account, signal) => {
    const { cli } = providerInfo(account);
    const ask = askOf(providerOf(account));
    if (ask) return ask(account, signal);
    return Promise.reject(new Error(cli === "none" ? `Unknown provider "${providerOf(account)}"` : providerOf(account) === "gateway" ? "No quota ask for API gateway accounts" : `${cli} not installed`));
  };
  return Object.assign(fetch, { has: (provider: Provider) => askOf(provider) !== undefined });
}
