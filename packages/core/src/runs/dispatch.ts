import fs from "node:fs";
import { GATEWAY_REFUSED, NO_KEY, expandHome } from "../accounts/env.js";
import { keychainService, readKey } from "../accounts/keychain.js";
import { folderAllowed, selectAccount, usedPct, type Candidate, type Exclusion } from "../accounts/select.js";
import { canonicalPath } from "../guards/paths.js";
import { markLimited, refreshStale, type UsageFetch } from "../status/quota-poller.js";
import type { Repos } from "../store/repos.js";
import { providerInfo } from "../providers.js";
import { providerOf, type Account, type AccountStatus, type Caller, type ConnectionState, type Limits, type Run } from "../types.js";
import { canAsk } from "../status/agy-usage.js";
import { gatewayUrl } from "../status/gateway-usage.js";
import { runAgy } from "./agy-run.js";
import { NEST_ENV, runClaude } from "./claude-run.js";
import { runCursor } from "./cursor-run.js";
import { processStart, sweepDeadRuns, type ControlOptions } from "./control.js";
import type { WorkerOutcome } from "./supervise.js";
import { cut } from "./tool-text.js";
import { planWorker, type WorkerPlan } from "./worker.js";

export interface DispatchRequest {
  prompt: string;
  cwd: string;
  label?: string;
  /** Account name (trimmed, case-insensitive); skips the quota comparison and the reserve. */
  account?: string;
  /** Never resume the folder's worker. */
  fresh?: boolean;
  readOnly?: boolean;
  retryOf?: number;
  /** Put before the prompt for the worker only; the run row and the app show the prompt as given. */
  preamble?: string;
  /** The Claude Code session that asked for this run; recorded on the row. */
  caller?: Caller;
}
export interface DispatchDeps {
  repos: Repos;
  /** Where each worker command is; a provider without a path is not installed and its accounts cannot take a run. */
  paths: { claude?: string; agy?: string; agent?: string };
  /** Asks an account for its quota; without it the stored numbers are used as they are. */
  fetch?: UsageFetch;
  env: NodeJS.ProcessEnv;
  /** The macOS `security` command that holds API gateway keys; default /usr/bin/security (tests give a fake). */
  securityPath?: string;
  now(): number;
  /** The dispatching process, recorded on the run so others can tell whether it is still alive and stop it. */
  pid: number;
  pidStart: string;
  /** Called once the run row exists, before the worker starts. */
  onStart?(run: Run, account: Account): void;
  /** How `ps` is asked (sweep, the worker's start time). Default /bin/ps with a 2 s timeout; tests give more time. */
  ps?: ControlOptions;
  signal?: AbortSignal;
}

export type RefuseCode = "nested" | "bad-cwd" | "too-many" | "too-fast" | "no-account" | "unknown-account" | "no-key";

export { NO_KEY };

/** Dispatch said no before creating a run. `message` is a short English sentence; callers format the details. */
export class DispatchRefused extends Error {
  code: RefuseCode;
  exclusions?: Exclusion[];
  constructor(code: RefuseCode, message: string, exclusions?: Exclusion[]) {
    super(message);
    this.name = "DispatchRefused";
    this.code = code;
    if (exclusions) this.exclusions = exclusions;
  }
}

const HOUR_MS = 60 * 60_000;
const DETAIL_CAP = 120;

/**
 * Guards, fresh quota, an account and a run row claimed in one transaction, the folder's worker
 * resumed when it can be, claude run, outcome recorded. Resolves with the finished run row (done | failed | limited |
 * stopped). Throws only DispatchRefused, and only before a run row exists; anything unexpected after that is recorded
 * on the row as failed.
 */
export async function dispatch(deps: DispatchDeps, req: DispatchRequest): Promise<Run> {
  if (deps.env[NEST_ENV]) throw new DispatchRefused("nested", "Delegating is not allowed from inside a run");
  const cwd = folderOf(req.cwd);
  const limits = deps.repos.settings.getLimits();
  if (deps.fetch) await refreshCandidates(deps, deps.fetch, req, cwd, limits);
  const keys = await gatewayKeys(deps, req);
  // Synchronous: two dispatchers (other processes included) see each other's run rows when they choose. A refusal is
  // returned rather than thrown inside, so the transaction commits the dead runs it swept.
  const claimed = deps.repos.tx(() => {
    try {
      return claim(deps, req, cwd, limits, keys);
    } catch (e) {
      if (e instanceof DispatchRefused) return e;
      throw e;
    }
  });
  if (claimed instanceof DispatchRefused) throw claimed;
  const { run, account, plan, key } = claimed;

  try {
    deps.onStart?.(run, account);
    const base = {
      account,
      cwd,
      prompt: req.preamble ? `${req.preamble}${req.prompt}` : req.prompt,
      runId: run.id,
      resume: plan.resume,
      readOnly: req.readOnly,
      timeoutMs: limits.runTimeoutMs,
      onEvent: (e: { kind: "tool" | "text"; text: string }) => {
        try {
          deps.repos.runEvents.add(run.id, e.kind, scrub(key, e.text), deps.now());
        } catch {
          // progress is for display; losing a line must not fail the run
        }
      },
      signal: deps.signal,
      onSpawn: (pid: number) => {
        try {
          deps.repos.runs.update(run.id, { workerPid: pid, workerPidStart: processStart(pid, deps.ps) });
        } catch {
          // without it a sweep cannot kill this worker if we die; the run itself is fine
        }
      },
    };
    const exe = pathFor(deps, account);
    const { cli } = providerInfo(account);
    if (!exe) throw new Error(`The ${cli} command was not given to dispatch`);
    const outcome =
      cli === "agy"
        ? await runAgy({ ...base, agyPath: exe })
        : cli === "agent"
          ? await runCursor({ ...base, agentPath: exe })
          : await runClaude({ ...base, claudePath: exe, ...(isGateway(account) ? { extraEnv: gatewayEnv(account, key) } : {}) });
    recordOutcome(deps, run.id, account, outcome, key);
  } catch (e) {
    recordCrash(deps, run, e);
  }
  try {
    return deps.repos.runs.get(run.id) ?? run;
  } catch {
    return run;
  }
}

/** The command that runs this account's worker, when it is installed. */
const pathFor = (deps: DispatchDeps, account: Account): string | undefined => {
  const { cli } = providerInfo(account);
  return cli === "none" ? undefined : deps.paths[cli];
};

/** Canonical folder (`~` expanded, symlinks resolved, no trailing slash); refuses a missing folder or a file. */
function folderOf(input: string): string {
  const dir = canonicalPath(expandHome(input));
  let isDir: boolean;
  try {
    isDir = fs.statSync(dir).isDirectory();
  } catch {
    throw new DispatchRefused("bad-cwd", `No such folder: ${input}`);
  }
  if (!isDir) throw new DispatchRefused("bad-cwd", `${input} is not a folder`);
  return dir;
}

const sameName = (accounts: Account[], name: string) => {
  const key = name.trim().toLocaleLowerCase();
  return accounts.filter((a) => a.name.trim().toLocaleLowerCase() === key);
};

/** Asks again for stale quota of the accounts that could take this run; a failed ask leaves the old numbers. */
async function refreshCandidates(deps: DispatchDeps, fetch: UsageFetch, req: DispatchRequest, cwd: string, limits: Limits): Promise<void> {
  const { repos } = deps;
  try {
    let accounts = repos.accounts.list();
    if (req.account !== undefined) {
      const named = sameName(accounts, req.account);
      accounts = named.length === 1 ? named : []; // an unknown or ambiguous name is refused later, in order
    } else {
      // An unnamed run can never take a named-only account (Cursor, Gemini): asking it would only cost time.
      accounts = accounts.filter((a) => !providerInfo(a).namedOnly);
    }
    const eligible = accounts.filter(
      // An account without a plan is still asked: numbers coming back is how a paid plan is noticed. One whose CLI is not installed is not.
      // A provider the fetch cannot ask about (no `has`: it asks them all) is left alone, so no error is stored on its accounts.
      // One marked not logged in is not asked (agy and agent would open a login), except a named API gateway account: its ask is
      // an HTTP call that opens nothing, and a good answer is how a key saved since clears the mark.
      (a) =>
        a.accepting &&
        pathFor(deps, a) !== undefined &&
        canAsk(fetch, a) &&
        (repos.status.get(a.id)?.connection?.state !== "not-logged-in" || (req.account !== undefined && isGateway(a))) &&
        folderAllowed(a, cwd),
    );
    await refreshStale(repos, fetch, eligible, limits.quotaStaleMs, deps.now);
  } catch {
    // only means older numbers; the run's note says so
  }
}

interface Claim {
  run: Run;
  account: Account;
  plan: WorkerPlan;
  /** The API gateway key of the chosen account (only for a gateway account); lives only in this call and the worker's environment. */
  key?: string;
}

const isGateway = (a: Pick<Account, "provider">): boolean => providerOf(a) === "gateway";

/**
 * The keys of the API gateway accounts this run could use, read from the Keychain before the claim (which is
 * synchronous). Only a named run can reach a gateway account (it is named only), so only that account's key is read.
 * A key that is missing, or that the Keychain does not give in time, is absent from the map.
 */
async function gatewayKeys(deps: DispatchDeps, req: DispatchRequest): Promise<Map<string, string>> {
  const keys = new Map<string, string>();
  if (req.account === undefined) return keys;
  try {
    const named = sameName(deps.repos.accounts.list(), req.account);
    if (named.length !== 1 || !isGateway(named[0]!)) return keys;
    const key = await readKey(keychainService(named[0]!), { ...(deps.securityPath ? { securityPath: deps.securityPath } : {}) });
    if (key !== undefined) keys.set(named[0]!.id, key);
  } catch {
    // the account list could not be read: claim fails the same way, in order
  }
  return keys;
}

/** The environment that points Claude Code at the account's gateway. All three model variables are the account's model. */
function gatewayEnv(account: Account, key: string | undefined): Record<string, string> {
  if (key === undefined) throw new Error(NO_KEY); // dispatch refuses a missing key before a run exists; this only guards the order
  if (!account.baseUrl || !account.model) throw new Error("This API gateway account needs a base URL and a model");
  return {
    ANTHROPIC_BASE_URL: gatewayUrl(account.baseUrl), // the one rule for where a key may go
    ANTHROPIC_AUTH_TOKEN: key,
    ANTHROPIC_MODEL: account.model,
    ANTHROPIC_SMALL_FAST_MODEL: account.model,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: account.model,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  };
}

/** Runs inside `repos.tx`: the caps, the choice and the new run row are one atomic step. */
function claim(deps: DispatchDeps, req: DispatchRequest, cwd: string, limits: Limits, keys: Map<string, string>): Claim {
  const { repos } = deps;
  const now = deps.now();
  sweepDeadRuns(repos, now, deps.ps);
  const running = repos.runs.running();
  if (running.length >= limits.maxConcurrent) {
    throw new DispatchRefused("too-many", `Runs in progress: ${running.length}, maximum ${limits.maxConcurrent} at once`);
  }
  const lastHour = repos.runs.countSince(now - HOUR_MS);
  if (lastHour >= limits.maxRunsPerHour) {
    throw new DispatchRefused("too-fast", `Runs delegated in the last 60 minutes: ${lastHour}, maximum ${limits.maxRunsPerHour}`);
  }

  const accounts = repos.accounts.list();
  const forced = req.account === undefined ? undefined : forcedAccount(accounts, req.account);
  const plans = new Map<string, WorkerPlan>();
  const cands: Candidate[] = accounts.map((account) => {
    const plan = planWorker(repos, account.id, cwd, limits, now, req.fresh === true);
    plans.set(account.id, plan);
    return {
      account,
      status: repos.status.get(account.id),
      running: running.filter((r) => r.accountId === account.id).length,
      warm: plan.resume !== undefined,
      installed: pathFor(deps, account) !== undefined,
    };
  });
  const sel = selectAccount(cands, cwd, limits, now, forced?.id);
  if (!sel.ok) {
    const msg = forced ? `Account ${forced.name} cannot take this run` : "No account can take this run";
    throw new DispatchRefused("no-account", msg, sel.exclusions);
  }

  // Before the row: a refusal is only ever thrown while no run exists.
  const key = keys.get(sel.account.id);
  if (isGateway(sel.account) && key === undefined) throw new DispatchRefused("no-key", NO_KEY);

  const plan = plans.get(sel.account.id)!;
  const status = cands.find((c) => c.account.id === sel.account.id)?.status;
  const run = repos.runs.insert({
    prompt: req.prompt,
    label: req.label,
    cwd,
    accountId: sel.account.id,
    // A resumed session is linked from the start, so a crash still leaves the worker's session on the row.
    sessionId: plan.resume,
    primaryWorker: plan.primaryWorker,
    readOnly: req.readOnly === true,
    status: "running",
    note: joinNotes(sel.note ?? quotaNote(status, limits, now, sel.account), folderNote(running, cwd)),
    pid: deps.pid,
    pidStart: deps.pidStart,
    retryOf: req.retryOf,
    callerPid: req.caller?.pid,
    callerStartedAt: req.caller?.startedAt,
    callerKind: req.caller?.kind,
    callerAccountId: req.caller?.accountId,
    createdAt: now,
  });
  return { run, account: sel.account, plan, ...(key !== undefined ? { key } : {}) };
}

function forcedAccount(accounts: Account[], name: string): Account {
  const named = sameName(accounts, name);
  if (named.length === 0) throw new DispatchRefused("unknown-account", `No account named "${name.trim()}"`);
  if (named.length > 1) {
    throw new DispatchRefused("unknown-account", `Several accounts are named "${name.trim()}", cannot tell which to use`);
  }
  return named[0]!;
}

/**
 * No folder lock, only a warning. Two workers in one folder may edit the same files; the caller (and the
 * owner, in the app) learns it from the run's note.
 */
function folderNote(running: Run[], cwd: string): string | undefined {
  const ids = running.filter((r) => r.cwd === cwd).map((r) => `#${r.id}`);
  return ids.length === 0 ? undefined : `Also running in this folder: ${ids.join(", ")}`;
}

function joinNotes(...notes: (string | undefined)[]): string | undefined {
  const present = notes.filter((n): n is string => Boolean(n));
  return present.length === 0 ? undefined : present.join(" · ");
}

const QUOTA_NOTE_MARGIN_MS = 5 * 60_000;
const NO_NUMBERS = "No quota numbers for this account"; // same words as selectAccount's note

/** Set when the chosen account has no numbers (e.g. --account), or its numbers could not be refreshed in time. */
function quotaNote(s: AccountStatus | undefined, limits: Limits, now: number, account: Account): string | undefined {
  if (!s || usedPct(s) === undefined) return NO_NUMBERS;
  if (s.quotaAt === undefined) return "Using old quota numbers, age unknown";
  // An account read only every so often (Cursor) is not old before its next read is due, plus the usual margin.
  const every = providerInfo(account).askEveryMs;
  if (now - s.quotaAt <= Math.max(limits.quotaStaleMs, every === undefined ? 0 : every + QUOTA_NOTE_MARGIN_MS)) return undefined;
  const d = new Date(s.quotaAt);
  const two = (n: number) => String(n).padStart(2, "0");
  return `Using old quota numbers from ${two(d.getHours())}:${two(d.getMinutes())}`;
}

/** What a failed run's error says about the account's connection, by the texts of its CLI. */
function connectionAfterFailure(account: Account, error: string): { state: ConnectionState; detail?: string } | undefined {
  // An API gateway account runs on `claude` but has no Claude login or plan: only the gateway refusing its key says anything.
  if (isGateway(account)) return GATEWAY_AUTH_FAILED.test(error) ? { state: "error", detail: GATEWAY_REFUSED } : undefined;
  const state = claudeFamilyState(account, error);
  return state ? { state } : undefined;
}

function claudeFamilyState(account: Account, error: string): ConnectionState | undefined {
  switch (providerInfo(account).cli) {
    case "agy":
      return /authentication (required|failed)/i.test(error) ? "not-logged-in" : undefined;
    case "agent":
      return /not logged in|authentication required|please log in/i.test(error) ? "not-logged-in" : undefined;
    case "none":
      return undefined;
    case "claude":
      return /not logged in/i.test(error) ? "not-logged-in" : isNoPlanError(error) ? "no-plan" : undefined;
  }
}

/** What a gateway run says when the gateway turns the key down: HTTP 401 or 403, LiteLLM's "Authentication Error", "invalid api key". */
const GATEWAY_AUTH_FAILED = /(?:API Error:?|status(?: code)?:?|HTTP)\s*(?:401|403)\b|\b(?:401 Unauthorized|403 Forbidden)\b|authentication error|invalid api key/i;

/** `text` without the account's key, should a worker or the gateway echo it back (an error that quotes the request, say). */
const scrub = (key: string | undefined, text: string): string => (key ? text.split(key).join("***") : text);

/** What a gateway says when the key's budget is used up (LiteLLM: "Budget has been exceeded! ..."); the exact text is a guess, so this is wide. */
const BUDGET_EXCEEDED = /budget has been exceeded|exceeded budget|budget_exceeded/i;

/** A failed run of a gateway account that says its budget is used up is a limit (the account is blocked), not a failure. */
function budgetLimit(account: Account, out: WorkerOutcome): WorkerOutcome {
  return isGateway(account) && out.kind === "failed" && BUDGET_EXCEEDED.test(out.error) ? { kind: "limited", message: out.error, sessionId: out.sessionId } : out;
}

/** Writes the outcome, and what it says about the account, in one transaction. `key` (a gateway account's) is kept out of every text. */
function recordOutcome(deps: DispatchDeps, runId: number, account: Account, outcome: WorkerOutcome, key?: string): void {
  const { repos } = deps;
  const out = clean(key, budgetLimit(account, outcome));
  const accountId = account.id;
  const now = deps.now();
  const sessionId = out.sessionId || undefined; // undefined keeps a resumed session's id
  repos.tx(() => {
    switch (out.kind) {
      case "done": {
        const { result, denials, inputTokens, outputTokens, contextTokens } = out;
        repos.runs.update(runId, { status: "done", result, denials, inputTokens, outputTokens, contextTokens, sessionId, finishedAt: now });
        break;
      }
      case "limited":
        repos.runs.update(runId, { status: "limited", error: out.message, sessionId, finishedAt: now });
        markLimited(repos, accountId, out.message, now);
        break;
      case "failed": {
        repos.runs.update(runId, { status: "failed", error: out.error, sessionId, finishedAt: now });
        // Each worker's own texts: Claude Code's mean nothing for agy or agent, and theirs nothing for Claude Code.
        const after = connectionAfterFailure(account, out.error);
        if (after) {
          // Read now, not before the run: the poller or the app may have written this status meanwhile.
          const current = repos.status.get(accountId) ?? { accountId };
          repos.status.set({ ...current, connection: { state: after.state, detail: after.detail ?? cut(out.error, DETAIL_CAP), checkedAt: now } });
        }
        break;
      }
      case "stopped":
        repos.runs.update(runId, { status: "stopped", sessionId, finishedAt: now });
        break;
    }
  });
}

/** The outcome with the key taken out of its texts. */
function clean(key: string | undefined, out: WorkerOutcome): WorkerOutcome {
  if (!key) return out;
  switch (out.kind) {
    case "done":
      return { ...out, result: scrub(key, out.result), denials: out.denials.map((d) => scrub(key, d)) };
    case "limited":
      return { ...out, message: scrub(key, out.message) };
    case "failed":
      return { ...out, error: scrub(key, out.error) };
    case "stopped":
      return out;
  }
}

function recordCrash(deps: DispatchDeps, run: Run, e: unknown): void {
  const error = `Error while delegating: ${e instanceof Error ? e.message : String(e)}`;
  try {
    deps.repos.runs.update(run.id, { status: "failed", error, finishedAt: deps.now() });
  } catch {
    // the store itself is failing; the row is swept as failed once this process is gone
  }
}

/**
 * Claude Code's text when Claude will not let it use the account's subscription (API error 403
 * oauth_not_allowed_for_organization), e.g. "Claude Code can't use your Claude subscription, usually because a payment
 * is past due". The account is logged in but cannot run until the plan is paid again.
 */
export function isNoPlanError(text: string): boolean {
  return /can['’]t use your Claude subscription|oauth_not_allowed_for_organization/i.test(text);
}
