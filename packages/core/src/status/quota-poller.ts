import { AGENT_NOT_LOGGED_IN, AGY_NOT_LOGGED_IN, GATEWAY_REFUSED, NO_KEY } from "../accounts/env.js";
import type { Repos } from "../store/repos.js";
import { CURSOR_ASK_EVERY_MS, providerInfo, type ProviderInfo } from "../providers.js";
import { canAsk } from "./agy-usage.js";
import { providerOf, type Account, type AccountLimit, type AccountStatus } from "../types.js";
import { parseLimitMessage, quotaFromAgyUsage, quotaFromCursorUsage, quotaFromKeyInfo, quotaFromUsageResponse, type QuotaSnapshot } from "./quota.js";
import type { UsageFetch } from "./usage-fetcher.js";

export { type UsageFetch } from "./usage-fetcher.js";

export const POLL_INTERVAL_MS = 60_000;
export const POLL_TIMEOUT_MS = 15_000;
/** An account whose ask failed (e.g. not logged in) is asked again by the poller only after this long. */
export const POLL_BACKOFF_MS = 5 * 60_000;
export { CURSOR_ASK_EVERY_MS };
/** How long a Cursor ask may take (the reader gives up after 30 s by itself). */
export const CURSOR_POLL_TIMEOUT_MS = 45_000;
const ERROR_CAP = 120;

const TIMEOUT = Symbol("timeout");
const CANCELLED = Symbol("cancelled");

const WINDOWS = ["fiveHour", "sevenDay", "models"] as const;

type Cli = ProviderInfo["cli"];
/** What answers an account's ask: its CLI, except an API gateway account, which runs on `claude` but is asked over HTTP. */
type Source = Cli | "gateway";
const sourceOf = (a: Account): Source => (providerOf(a) === "gateway" ? "gateway" : providerInfo(a).cli);

/** What each CLI rejects with when it wants a login (a gateway, when it has no key): only the account's own source can say so. */
const NOT_LOGGED_IN: Partial<Record<Source, string>> = { agy: AGY_NOT_LOGGED_IN, agent: AGENT_NOT_LOGGED_IN, gateway: NO_KEY };

/** The least time between two asks for this account (0: no minimum), counted from the last answer or failure. */
const askEveryMs = (a: Account) => providerInfo(a).askEveryMs ?? 0;

/** Whether the account was asked (answer or failure) less than its minimum time ago. */
function askedRecently(s: AccountStatus | undefined, a: Account, now: number): boolean {
  const every = askEveryMs(a);
  if (!every) return false;
  const last = Math.max(s?.quotaAt ?? -Infinity, s?.pollErrorAt ?? -Infinity);
  return now - last < every;
}

/** Reads an answer as its CLI's: each sends its own shape. */
function snapshotOf(cli: Source, res: unknown): (QuotaSnapshot & { onDemand?: boolean }) | null {
  if (cli === "agy") return quotaFromAgyUsage(res);
  if (cli === "agent") return quotaFromCursorUsage(res);
  if (cli === "gateway") return quotaFromKeyInfo(res);
  return quotaFromUsageResponse(res);
}

/**
 * Asks one account for its plan quota and stores the answer in `repos.status`. Never throws for a failed or hung ask:
 * the error goes to `pollError` (numbers from before are kept) and the stored status is returned. `signal` abandons
 * the ask (and aborts the one passed to `fetch`) without storing anything.
 *
 * Limit bookkeeping: a full window in the answer sets `limit`. An answer with no full window removes a limit that came
 * from a full window (its `at` equals `quotaAt`: only a poll writes both), or one with no `until` or whose `until` has
 * passed; a Cursor answer that is not blocked removes any limit. A limit set by `markLimited` with a future `until` stays: the run's own error is stronger evidence than a poll.
 */
export async function refreshQuota(repos: Repos, fetch: UsageFetch, a: Account, now: () => number = Date.now, signal?: AbortSignal): Promise<AccountStatus> {
  const current = () => repos.status.get(a.id) ?? { accountId: a.id };
  if (signal?.aborted) return current();
  const ac = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onCancel: (() => void) | undefined;
  const cli = sourceOf(a);
  const gate = new Promise<typeof TIMEOUT | typeof CANCELLED>((resolve) => {
    timer = setTimeout(() => (ac.abort(), resolve(TIMEOUT)), cli === "agent" ? CURSOR_POLL_TIMEOUT_MS : POLL_TIMEOUT_MS);
    onCancel = () => (ac.abort(), resolve(CANCELLED));
    signal?.addEventListener("abort", onCancel, { once: true });
  });
  let res: unknown;
  let error: string | undefined;
  let loginWanted = false; // the account's CLI said it is not logged in
  let keyRefused = false; // the gateway said no to the key
  try {
    const out = await Promise.race([fetch(a, ac.signal), gate]);
    if (out === CANCELLED) return current();
    if (out === TIMEOUT) error = "Could not get quota: timed out";
    else res = out;
  } catch (e) {
    loginWanted = e instanceof Error && NOT_LOGGED_IN[cli] !== undefined && e.message === NOT_LOGGED_IN[cli];
    keyRefused = cli === "gateway" && e instanceof Error && e.message === GATEWAY_REFUSED;
    error = `Could not get quota: ${(e instanceof Error ? e.message : String(e)).slice(0, ERROR_CAP)}`;
  } finally {
    clearTimeout(timer);
    if (onCancel) signal?.removeEventListener("abort", onCancel);
    ac.abort(); // harmless once the ask is over; a timeout or a cancel has already ended the Claude process
  }
  if (signal?.aborted) return current();

  // The shape of the answer depends on the CLI asked.
  const snap = error ? null : snapshotOf(cli, res);
  // An answer with no readable window (the experimental API changed shape) proves nothing about the account.
  const unreadable = snap && !snap.fiveHour && !snap.sevenDay && !snap.models && !snap.blocked;
  const at = now();
  // Re-read, merge and write in one transaction: a limit or a connection another process (a run, the app) committed
  // while the ask was out must not be overwritten by the status read before it.
  return repos.tx(() => {
    const status = current();
    if (!snap || unreadable) {
      const pollError = error ?? (snap ? "Could not read the quota numbers" : noNumbers(res, cli));
      const connection = loginWanted
        ? { state: "not-logged-in" as const, detail: NOT_LOGGED_IN[cli]!, checkedAt: at }
        : keyRefused
          ? { state: "error" as const, detail: GATEWAY_REFUSED, checkedAt: at }
          : status.connection;
      return save(repos, { ...status, ...(connection ? { connection } : {}), pollError, pollErrorAt: at });
    }

    const { pollError: _, pollErrorAt: _e, fiveHour: _5, sevenDay: _7, models: _m, onDemand: _o, ...rest } = status;
    const next: AccountStatus = {
      ...rest,
      ...(snap.fiveHour ? { fiveHour: snap.fiveHour } : {}),
      ...(snap.sevenDay ? { sevenDay: snap.sevenDay } : {}),
      ...(snap.models ? { models: snap.models } : {}),
      ...(snap.onDemand !== undefined ? { onDemand: snap.onDemand } : {}),
      quotaAt: at,
    };
    if (snap.blocked) {
      const { message, model, until } = snap.blocked;
      next.limit = { message, ...(model ? { model } : {}), ...(until !== undefined ? { until } : {}), at };
    } else if (next.limit && (cli === "agent" || next.limit.at === status.quotaAt || next.limit.until === undefined || next.limit.until <= at)) {
      // A panel read that is not blocked frees a Cursor account even from a limit a run set: the panel is the whole truth there.
      delete next.limit;
    }
    // A login made outside the app shows up here before anyone re-checks the connection.
    // So does a plan paid again: an account without a plan gets no quota numbers.
    // A gateway that answers with budgets again clears any error it was marked with (a refused key, a Check that got no answer).
    if (next.connection?.state === "not-logged-in" || next.connection?.state === "no-plan" || (cli === "gateway" && next.connection?.state === "error")) next.connection = { state: "connected", checkedAt: at };
    return save(repos, next);
  });
}

/**
 * Refreshes, one after another (each ask starts a Claude process), the accounts whose quota is older than `staleMs`.
 * An account whose last ask failed less than `POLL_BACKOFF_MS` ago is skipped, so a broken account does not slow
 * every caller down; its old numbers stay. A Cursor account is asked at most every CURSOR_ASK_EVERY_MS.
 */
export async function refreshStale(repos: Repos, fetch: UsageFetch, accounts: Account[], staleMs: number, now: () => number = Date.now): Promise<void> {
  for (const a of accounts) {
    const s = repos.status.get(a.id);
    const t = now();
    if (s?.pollErrorAt !== undefined && t - s.pollErrorAt < POLL_BACKOFF_MS) continue;
    if (askedRecently(s, a, t)) continue;
    if (s?.quotaAt === undefined || t - s.quotaAt > staleMs) await refreshQuota(repos, fetch, a, now);
  }
}

/**
 * Marks the account blocked after a run hit a limit; `until` from the text, else the latest reset among full windows.
 * Not for a Cursor account with on-demand billing on: its full Included window does not block it, so the end is unknown
 * (the usual 60 minutes) rather than the monthly reset.
 */
export function markLimited(repos: Repos, accountId: string, message: string, now: number): void {
  const status: AccountStatus = repos.status.get(accountId) ?? { accountId };
  const parsed = parseLimitMessage(message, now);
  let until = parsed.until;
  const account = repos.accounts.get(accountId);
  const overIncluded = account !== undefined && providerInfo(account).cli === "agent" && status.onDemand === true;
  if (until === undefined && !overIncluded) {
    const full = [status.fiveHour, status.sevenDay, ...(status.models ?? [])].flatMap((w) => (w && w.usedPct >= 100 && w.resetsAt !== undefined ? [w.resetsAt] : []));
    if (full.length) until = Math.max(...full);
  }
  const limit: AccountLimit = { message: message.slice(0, ERROR_CAP), ...(parsed.model ? { model: parsed.model } : {}), ...(until !== undefined ? { until } : {}), at: now };
  repos.status.set({ ...status, limit });
}

/**
 * Refreshes every account's quota on a timer (for the app). The account list is read on every tick, so accounts added
 * later are picked up. An account whose ask failed is skipped for `POLL_BACKOFF_MS`; a Cursor account is asked at most
 * every CURSOR_ASK_EVERY_MS, counted from the last ask wherever it was made (the poller, Check, a run).
 */
export class QuotaPoller {
  private readonly nextPollAt = new Map<string, number>();
  private loop?: ReturnType<typeof setTimeout>;
  /** Aborts the ask in flight (its Claude process is closed). */
  private inFlight?: AbortController;
  private started = false;
  private stopped = false;

  constructor(
    private readonly repos: Repos,
    private readonly fetch: UsageFetch,
  ) {}

  /** Polls now, then every `intervalMs`. Does nothing after `stop()` or when already started. */
  start(intervalMs = POLL_INTERVAL_MS): void {
    if (this.started || this.stopped) return;
    this.started = true;
    const tick = async () => {
      await this.pollOnce();
      if (!this.stopped) {
        this.loop = setTimeout(() => void tick(), intervalMs);
        (this.loop as { unref?: () => void }).unref?.();
      }
    };
    void tick();
  }

  /** Aborts the ask in flight and prevents further ticks. */
  stop(): void {
    this.stopped = true;
    this.inFlight?.abort();
    if (this.loop) clearTimeout(this.loop);
    this.loop = undefined;
  }

  private async pollOnce(): Promise<void> {
    for (const a of this.repos.accounts.list()) {
      if (this.stopped) return;
      if ((this.nextPollAt.get(a.id) ?? 0) > Date.now()) continue;
      // A provider whose CLI is not installed is not asked: that is no error of the account.
      if (!canAsk(this.fetch, a)) continue;
      const s = this.repos.status.get(a.id);
      // agy opens a Google login tab in the browser each time it is asked while logged out, and agent waits for a key
      // that opens one: only Check or Log in asks again.
      if (NOT_LOGGED_IN[providerInfo(a).cli] && s?.connection?.state === "not-logged-in") continue;
      if (askedRecently(s, a, Date.now())) continue;
      const ac = new AbortController();
      this.inFlight = ac;
      try {
        const res = await refreshQuota(this.repos, this.fetch, a, Date.now, ac.signal);
        if (ac.signal.aborted) return;
        if (res.pollError) this.nextPollAt.set(a.id, Date.now() + POLL_BACKOFF_MS);
        else this.nextPollAt.delete(a.id);
      } catch {
        // the store failed (e.g. locked): try again next tick rather than end the loop
      } finally {
        if (this.inFlight === ac) this.inFlight = undefined;
      }
    }
  }
}

/** Why an answer had no numbers: one that offers rate limits but sends none comes from an account without a plan. */
function noNumbers(res: unknown, cli: Source): string {
  if (cli === "gateway") return "The gateway reports no budgets for this key";
  if (cli === "agy") return "agy gave no quota numbers (not logged in?)";
  if (cli === "agent") return "Could not read Cursor usage";
  const r = typeof res === "object" && res !== null ? (res as Record<string, unknown>) : {};
  return r.rate_limits_available === true && r.rate_limits === null
    ? "Claude gave no quota numbers for this account (no Claude plan?)"
    : "The account has no quota numbers (not logged in?)";
}

function save(repos: Repos, s: AccountStatus): AccountStatus {
  repos.status.set(s);
  return s;
}
