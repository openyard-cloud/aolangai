import fs from "node:fs";
import path from "node:path";
import {
  isNoPlanError,
  AGENT_NOT_FOUND,
  AGY_NOT_FOUND,
  CLAUDE_NOT_FOUND,
  DispatchRefused,
  createAgyUsageFetcher,
  createCursorUsageFetcher,
  createGatewayUsageFetcher,
  createProviderFetch,
  createUsageFetcher,
  dispatch,
  findExecutable,
  providerInfo,
  providerOf,
  processStart,
  usedPct,
  callerOfRun,
  type Account,
  type Caller,
  type DispatchRequest,
  type Repos,
  type Run,
  type UsageFetch,
} from "@aolangai/core";
import type { Io } from "../io.js";
import { PREFIX, doneStdout, failedLine, failoverLine, limitedLine, refusalLines, startLine, stoppedLine } from "../output.js";

export interface RunOptions {
  prompt: string;
  fromStdin: boolean;
  cwd?: string;
  label?: string;
  account?: string;
  fresh: boolean;
  readOnly: boolean;
  retryOf?: number;
  /** Move a run that hits its account's limit to another account. Off with --no-failover; never with --account. */
  failover: boolean;
}

/** How many times one task moves to another account after a limit. */
export const MAX_FAILOVERS = 2;

/**
 * What the worker on the next account reads before the task. It starts a new session: the files are all it gets
 * from the run that stopped.
 */
export const failoverPreamble = (why: MoveReason) =>
  `This task was started by another worker, on another account, which ${why === "limit" ? "hit its usage limit" : "could not use its Claude plan"} before it finished. ` +
  "This folder may already hold part of that work. Look at its current state first (for example `git status` and " +
  "`git diff`), keep what is done and correct, and finish the rest.\n\n---\n\n";
export const FAILOVER_PREAMBLE = failoverPreamble("limit");

/** Why a run's task moves to another account: its account hit its limit, or Claude refused the account's plan. */
export type MoveReason = "limit" | "no-plan";
const moveReason = (r: Run): MoveReason | undefined =>
  r.status === "limited" ? "limit" : r.status === "failed" && isNoPlanError(r.error ?? "") ? "no-plan" : undefined;

export interface RunContext {
  repos: Repos;
  io: Io;
  env: NodeJS.ProcessEnv;
  /** The database file; the quota probe folder lives next to it. */
  dbFile: string;
  /** The Claude Code session that called this command; absent means no caller is recorded. */
  findCaller?: () => Caller | undefined;
  readStdin(): Promise<string>;
  /** The `security` command that holds API gateway keys; default /usr/bin/security. Set by tests only (through `main`'s options). */
  securityPath?: string;
}

export interface IdentityDeps {
  read(pid: number): string | undefined;
  sleep(ms: number): Promise<void>;
}

/**
 * This process's start time as `ps` prints it, recorded on the run so others can tell it is still alive. `ps` may
 * not answer under load: one retry after 200 ms; never an empty value.
 */
export async function ownProcessStart(pid: number, d: IdentityDeps = { read: (p) => processStart(p), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) }): Promise<string | undefined> {
  const first = d.read(pid);
  if (first) return first;
  await d.sleep(200);
  return d.read(pid) || undefined;
}

/**
 * TEST ONLY (AOLANGAI_TEST_QUOTA_HANG=<file>): a quota ask that never answers, so a test can send a signal while dispatch
 * is still refreshing quota, without starting the Agent SDK. It touches <file> when the ask begins and rejects when aborted.
 */
function hangingAsk(marker: string): UsageFetch {
  return (_account, signal) =>
    new Promise((_resolve, reject) => {
      fs.writeFileSync(marker, "asking");
      const fail = () => reject(new Error("The quota check was cancelled"));
      if (signal.aborted) fail();
      else signal.addEventListener("abort", fail, { once: true });
    });
}

/**
 * The caller a run records. A retry (and so a failover, which retries the run that stopped) belongs to the session that
 * started the task, so it takes that run's caller and never asks the finder. Finding the caller must never fail a run:
 * any error means no caller.
 */
function callerFor(o: RunOptions, c: RunContext): Caller | undefined {
  try {
    if (o.retryOf !== undefined) {
      const earlier = c.repos.runs.get(o.retryOf);
      return earlier ? callerOfRun(earlier) : undefined;
    }
    return c.findCaller?.();
  } catch {
    return undefined;
  }
}

/**
 * The account a run is for. A named account wins. A retry of a run on a named-only account (Gemini, Cursor, API gateway) stays on it:
 * it is used only when named, so the retry counts as named (no failover). A retry of a Claude run is left unnamed and
 * never goes to a named-only account.
 */
function accountFor(o: RunOptions, c: RunContext): string | undefined {
  if (o.account !== undefined || o.retryOf === undefined) return o.account;
  try {
    const earlier = c.repos.runs.get(o.retryOf);
    const account = earlier ? c.repos.accounts.get(earlier.accountId) : undefined;
    return account && providerInfo(account).namedOnly ? account.name : undefined;
  } catch {
    return undefined;
  }
}

const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/** Exit code of `aolangai run`. */
export async function runCommand(o: RunOptions, c: RunContext): Promise<number> {
  const { repos, io } = c;
  const prompt = o.fromStdin ? await c.readStdin() : o.prompt;
  if (prompt.trim() === "") {
    io.err(`${PREFIX}The prompt is empty\n`);
    return 2;
  }
  const claudePath = findExecutable("claude") ?? undefined;
  const agyPath = findExecutable("agy") ?? undefined;
  const agentPath = findExecutable("agent") ?? undefined;
  if (!claudePath && !agyPath && !agentPath) {
    io.err(`${PREFIX}${CLAUDE_NOT_FOUND}\n${PREFIX}${AGY_NOT_FOUND}\n${PREFIX}${AGENT_NOT_FOUND}\n`);
    return 2;
  }
  const pidStart = await ownProcessStart(process.pid);
  if (!pidStart) {
    io.err(`${PREFIX}Could not read this command's own process info (ps)\n`);
    return 2;
  }

  // From here a signal means "stop the run": the handlers stay until we exit, so a second signal while the run is
  // being stopped cannot kill us before its row is recorded.
  const abort = new AbortController();
  const onSignal = () => abort.abort();
  for (const s of SIGNALS) process.on(s, onSignal);

  let fetch: UsageFetch | undefined;
  if (c.env.AOLANGAI_NO_QUOTA_REFRESH !== "1") {
    // Each account is asked by its own CLI; a CLI that is not installed is not asked.
    const quotaCwd = path.join(path.dirname(c.dbFile), "quota-probe");
    const ask = c.env.AOLANGAI_TEST_QUOTA_HANG
      ? (() => { const h = hangingAsk(c.env.AOLANGAI_TEST_QUOTA_HANG!); return createProviderFetch({ claude: h, agy: h, agent: h, gateway: h }); })()
      : createProviderFetch({
          ...(claudePath ? { claude: createUsageFetcher({ claudePath, cwd: quotaCwd }) } : {}),
          ...(agyPath ? { agy: createAgyUsageFetcher({ agyPath, cwd: quotaCwd }) } : {}),
          // A Cursor ask starts agent's screen (some seconds): it is made at most every 15 minutes (refreshStale).
          ...(agentPath ? { agent: createCursorUsageFetcher({ agentPath, cwd: path.join(path.dirname(c.dbFile), "cursor-probe") }) } : {}),
          // An API gateway account is asked over HTTP (its key from the Keychain), at most every 5 minutes (refreshStale).
          gateway: createGatewayUsageFetcher({ ...(c.securityPath ? { securityPath: c.securityPath } : {}) }),
        });
    // `has` stays on the wrapper: dispatch leaves out the accounts of a provider that has no ask (a CLI not installed).
    fetch = Object.assign((a: Account, signal: AbortSignal) => ask(a, AbortSignal.any([signal, abort.signal])), { has: ask.has });
  }

  const caller = callerFor(o, c);
  const account = accountFor(o, c);
  const attempt = (over: Partial<DispatchRequest>) =>
    dispatch(
      {
        repos,
        paths: { claude: claudePath, agy: agyPath, agent: agentPath },
        ...(fetch ? { fetch } : {}),
        env: c.env,
        ...(c.securityPath ? { securityPath: c.securityPath } : {}),
        now: Date.now,
        pid: process.pid,
        pidStart,
        signal: abort.signal,
        onStart: (r, account) => {
          try {
            io.err(startLine({ runId: r.id, accountName: account.name, sessionId: r.sessionId, note: r.note }) + "\n");
          } catch {
            // the notice is only for the caller; the run goes on
          }
        },
      },
      { prompt, cwd: o.cwd ?? process.cwd(), label: o.label || undefined, account, fresh: o.fresh, readOnly: o.readOnly, retryOf: o.retryOf, caller, ...over },
    );
  const refused = (e: unknown) => {
    if (!(e instanceof DispatchRefused)) throw e;
    const detail = (id: string) => ({ usedPct: usedPct(repos.status.get(id)), reservePct: repos.accounts.get(id)?.reservePct ?? 90, provider: providerOf(repos.accounts.get(id) ?? {}) });
    io.err(refusalLines(e.code, e.message, e.exclusions, detail, repos.settings.getLimits(), Date.now()).join("\n") + "\n");
  };
  const accountName = (r: Run) => repos.accounts.get(r.accountId)?.name ?? r.accountId;

  let run: Run;
  try {
    run = await attempt({});
  } catch (e) {
    refused(e);
    return 2;
  }

  // The account that hit its limit is now marked limited (one Claude refused is marked no-plan), so the next choice
  // leaves it out. The new run is a retry of the one that stopped, in a new session, and the app takes the stopped one
  // out of Needs you.
  const failover = o.failover && account === undefined;
  for (let moves = 0, why = moveReason(run); failover && why && moves < MAX_FAILOVERS && !abort.signal.aborted; moves++, why = moveReason(run)) {
    io.err(failoverLine(run.id, accountName(run), why) + "\n");
    try {
      run = await attempt({ retryOf: run.id, fresh: true, preamble: failoverPreamble(why) });
    } catch (e) {
      refused(e);
      if (why === "limit") {
        io.err(limitedLine(run.id, accountName(run)) + "\n");
        return 3;
      }
      io.err(failedLine(run.id, run.error ?? "unknown cause") + "\n");
      return 1;
    }
  }

  switch (run.status) {
    case "done":
      io.out(doneStdout(run.result, run.denials));
      return 0;
    case "limited":
      io.err(limitedLine(run.id, accountName(run)) + "\n");
      return 3;
    case "stopped":
      io.err(stoppedLine(run.id) + "\n");
      return 130;
    case "failed":
      io.err(failedLine(run.id, run.error ?? "unknown cause") + "\n");
      return 1;
    default:
      io.err(failedLine(run.id, "could not read the result back from the store") + "\n");
      return 1;
  }
}
