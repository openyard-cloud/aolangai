import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { openDb } from "../store/db.js";
import { createRepos, type Repos } from "../store/repos.js";
import type { Account } from "../types.js";
import fs from "node:fs";
import { GATEWAY_REFUSED, NO_KEY } from "../accounts/env.js";
import { createProviderFetch } from "./agy-usage.js";
import { CURSOR_ASK_EVERY_MS, CURSOR_POLL_TIMEOUT_MS, POLL_BACKOFF_MS, POLL_TIMEOUT_MS, QuotaPoller, markLimited, refreshQuota, refreshStale, type UsageFetch } from "./quota-poller.js";

const NOW = Date.parse("2026-11-15T10:28:00Z");
// Same shape as the real response used in quota.test.ts.
const RESPONSE = {
  rate_limits_available: true,
  rate_limits: {
    five_hour: { utilization: 15, resets_at: "2026-11-15T12:00:00Z" },
    seven_day: { utilization: 2, resets_at: "2026-11-22T18:00:00Z" },
    model_scoped: [{ display_name: "Fable", utilization: 0, resets_at: "2026-11-22T18:00:00Z" }],
  },
};
const withLimits = (rate_limits: Record<string, unknown>) => ({ ...RESPONSE, rate_limits: { ...RESPONSE.rate_limits, ...rate_limits } });
const FULL_5H = withLimits({ five_hour: { utilization: 100, resets_at: "2026-11-15T12:00:00Z" } });
const FABLE = "You've hit your Fable limit · resets Nov 16 at 1am (Asia/Saigon). Switch to another model to continue.";
const FABLE_UNTIL = Date.parse("2026-11-15T18:00:00Z");

const account = (id: string, p: Partial<Account> = {}): Account => ({ id, name: id.toUpperCase(), accepting: false, allowedDirs: [], reservePct: 90, ...p });

function setup(ids: string[] = ["p"]) {
  const repos = createRepos(openDb(":memory:"));
  for (const id of ids) repos.accounts.insert(account(id));
  return repos;
}
const stored = (repos: Repos, id = "p") => repos.status.get(id);

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("refreshQuota", () => {
  test("stores the numbers and when they arrived", async () => {
    const repos = setup();
    const res = await refreshQuota(repos, async () => RESPONSE, account("p"));
    expect(res).toEqual(stored(repos));
    expect(res).toEqual({
      accountId: "p",
      fiveHour: { usedPct: 15, resetsAt: Date.parse("2026-11-15T12:00:00Z") },
      sevenDay: { usedPct: 2, resetsAt: Date.parse("2026-11-22T18:00:00Z") },
      models: [{ name: "Fable", usedPct: 0, resetsAt: Date.parse("2026-11-22T18:00:00Z") }],
      quotaAt: NOW,
    });
  });

  test("uses the clock it is given", async () => {
    const repos = setup();
    await refreshQuota(repos, async () => RESPONSE, account("p"), () => 42);
    expect(stored(repos)?.quotaAt).toBe(42);
  });

  test("a failed ask keeps the old numbers, notes the error capped at 120 characters, and never throws", async () => {
    const repos = setup();
    await refreshQuota(repos, async () => RESPONSE, account("p"));
    const res = await refreshQuota(repos, async () => Promise.reject(new Error("x".repeat(300))), account("p"));
    expect(res).toEqual(stored(repos));
    expect(res).toMatchObject({ fiveHour: { usedPct: 15 }, quotaAt: NOW });
    expect(res.pollError).toMatch(/^Could not get quota: x{120}$/);
  });

  test("a failed first ask stores the error alone", async () => {
    const repos = setup();
    const res = await refreshQuota(repos, async () => Promise.reject("boom"), account("p"));
    expect(res).toEqual({ accountId: "p", pollError: "Could not get quota: boom", pollErrorAt: NOW });
  });

  test("a hung ask is aborted after POLL_TIMEOUT_MS and resolves with an error", async () => {
    const repos = setup();
    await refreshQuota(repos, async () => RESPONSE, account("p"));
    let signal!: AbortSignal;
    const done = refreshQuota(repos, (_a, s) => ((signal = s), new Promise(() => {})), account("p"));
    await vi.advanceTimersByTimeAsync(POLL_TIMEOUT_MS - 1);
    expect(signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const res = await done;
    expect(signal.aborted).toBe(true);
    expect(res).toMatchObject({ fiveHour: { usedPct: 15 }, pollError: "Could not get quota: timed out" });
    expect(vi.getTimerCount()).toBe(0);
  });

  test("an answer with no plan limits is a failure that keeps the old numbers", async () => {
    const repos = setup();
    await refreshQuota(repos, async () => RESPONSE, account("p"));
    const res = await refreshQuota(repos, async () => ({ rate_limits_available: false, rate_limits: null }), account("p"));
    expect(res).toMatchObject({ fiveHour: { usedPct: 15 }, pollError: "The account has no quota numbers (not logged in?)" });
  });

  test("an answer that has rate limits but no numbers says so, without blaming the login", async () => {
    const repos = setup();
    await refreshQuota(repos, async () => RESPONSE, account("p"));
    const res = await refreshQuota(repos, async () => ({ subscription_type: "pro", rate_limits_available: true, rate_limits: null }), account("p"));
    expect(res).toMatchObject({ fiveHour: { usedPct: 15 }, pollError: "Claude gave no quota numbers for this account (no Claude plan?)" });
  });

  test("an answer with no readable window is a failure, not a healthy account", async () => {
    const repos = setup();
    await refreshQuota(repos, async () => FULL_5H, account("p"));
    const res = await refreshQuota(repos, async () => ({ rate_limits_available: true, rate_limits: {} }), account("p"));
    expect(res).toMatchObject({ fiveHour: { usedPct: 100 }, pollError: "Could not read the quota numbers" });
    expect(res.limit).toBeDefined();
  });

  test("a good answer clears the error", async () => {
    const repos = setup();
    await refreshQuota(repos, async () => Promise.reject(new Error("x")), account("p"));
    const res = await refreshQuota(repos, async () => RESPONSE, account("p"));
    expect(res.pollError).toBeUndefined();
    expect("pollError" in res).toBe(false);
  });

  test("drops windows the new answer no longer carries", async () => {
    const repos = setup();
    await refreshQuota(repos, async () => RESPONSE, account("p"));
    const res = await refreshQuota(repos, async () => ({ rate_limits_available: true, rate_limits: { five_hour: { utilization: 20 } } }), account("p"));
    expect(res.fiveHour).toEqual({ usedPct: 20 });
    expect(res.sevenDay).toBeUndefined();
    expect(res.models).toBeUndefined();
  });

  test("a full window sets a limit until its reset", async () => {
    const repos = setup();
    const res = await refreshQuota(repos, async () => FULL_5H, account("p"));
    expect(res.limit).toEqual({ message: "Out of 5-hour quota", until: Date.parse("2026-11-15T12:00:00Z"), at: NOW });
  });

  test("a full model window keeps its model name in the limit", async () => {
    const repos = setup();
    const res = await refreshQuota(repos, async () => withLimits({ model_scoped: [{ display_name: "Fable", utilization: 100, resets_at: "2026-11-20T00:00:00Z" }] }), account("p"));
    expect(res.limit).toMatchObject({ model: "Fable", until: Date.parse("2026-11-20T00:00:00Z") });
  });

  test("a later answer under 100% removes a limit that came from a full window", async () => {
    const repos = setup();
    await refreshQuota(repos, async () => FULL_5H, account("p"));
    vi.advanceTimersByTime(60_000); // the window has not reset yet by the clock
    const res = await refreshQuota(repos, async () => RESPONSE, account("p"));
    expect(res.limit).toBeUndefined();
    expect("limit" in res).toBe(false);
    expect(stored(repos)?.limit).toBeUndefined();
  });

  test("a limit set by a run with a future reset survives a healthy answer", async () => {
    const repos = setup();
    await refreshQuota(repos, async () => RESPONSE, account("p"));
    vi.advanceTimersByTime(1000);
    markLimited(repos, "p", FABLE, Date.now());
    vi.advanceTimersByTime(1000);
    const res = await refreshQuota(repos, async () => RESPONSE, account("p"));
    expect(res.limit).toMatchObject({ model: "Fable", until: FABLE_UNTIL });
    expect(res.quotaAt).toBe(Date.now());
  });

  test("a limit set by a run is replaced by a full window, then goes with it", async () => {
    const repos = setup();
    markLimited(repos, "p", FABLE, NOW);
    vi.advanceTimersByTime(1000);
    expect((await refreshQuota(repos, async () => FULL_5H, account("p"))).limit?.message).toBe("Out of 5-hour quota");
    vi.advanceTimersByTime(1000);
    expect((await refreshQuota(repos, async () => RESPONSE, account("p"))).limit).toBeUndefined();
  });

  test("a limit set by a run is removed once its reset has passed, or when it has no reset", async () => {
    const repos = setup();
    markLimited(repos, "p", FABLE, NOW);
    vi.setSystemTime(FABLE_UNTIL);
    expect((await refreshQuota(repos, async () => RESPONSE, account("p"))).limit).toBeUndefined();

    markLimited(repos, "p", "rate limit exceeded", Date.now());
    expect(stored(repos)?.limit).toBeDefined();
    vi.advanceTimersByTime(1000);
    expect((await refreshQuota(repos, async () => RESPONSE, account("p"))).limit).toBeUndefined();
  });

  test("a failed ask leaves the limit alone", async () => {
    const repos = setup();
    markLimited(repos, "p", FABLE, NOW);
    const res = await refreshQuota(repos, async () => Promise.reject(new Error("x")), account("p"));
    expect(res.limit).toMatchObject({ model: "Fable" });
  });

  test("a good answer marks a not-logged-in or no-plan account connected, and leaves other states alone", async () => {
    const repos = setup(["p", "q", "r", "s"]);
    repos.status.set({ accountId: "p", connection: { state: "not-logged-in", checkedAt: 1 } });
    repos.status.set({ accountId: "s", connection: { state: "no-plan", detail: "payment past due", checkedAt: 1 } });
    repos.status.set({ accountId: "q", connection: { state: "connected", detail: "max", checkedAt: 1 } });
    repos.status.set({ accountId: "r", connection: { state: "error", detail: "x", checkedAt: 1 } });
    for (const id of ["p", "q", "r", "s"]) await refreshQuota(repos, async () => RESPONSE, account(id));
    expect(stored(repos, "p")?.connection).toEqual({ state: "connected", checkedAt: NOW });
    expect(stored(repos, "s")?.connection).toEqual({ state: "connected", checkedAt: NOW });
    expect(stored(repos, "q")?.connection).toEqual({ state: "connected", detail: "max", checkedAt: 1 });
    expect(stored(repos, "r")?.connection).toEqual({ state: "error", detail: "x", checkedAt: 1 });
  });

  test("a failed ask leaves the connection alone", async () => {
    const repos = setup();
    repos.status.set({ accountId: "p", connection: { state: "not-logged-in", checkedAt: 1 } });
    const res = await refreshQuota(repos, async () => Promise.reject(new Error("x")), account("p"));
    expect(res.connection).toEqual({ state: "not-logged-in", checkedAt: 1 });
  });
});

describe("refreshQuota: one transaction for the write", () => {
  /** Records, for every status read and write, whether it ran inside `repos.tx`. */
  function watched(repos: Repos) {
    let depth = 0;
    const log: string[] = [];
    const tx = repos.tx.bind(repos);
    repos.tx = (fn) => {
      depth++;
      try {
        return tx(fn);
      } finally {
        depth--;
      }
    };
    const { get, set } = repos.status;
    repos.status.get = (id) => (log.push(`get ${depth > 0 ? "in" : "out"}`), get(id));
    repos.status.set = (st) => (log.push(`set ${depth > 0 ? "in" : "out"}`), set(st));
    return log;
  }

  test("re-reads, merges and writes inside one transaction, keeping a limit set while the ask was out", async () => {
    const repos = setup();
    const log = watched(repos);
    const res = await refreshQuota(repos, async () => {
      markLimited(repos, "p", FABLE, NOW); // another process's run hits a limit meanwhile
      log.length = 0;
      return RESPONSE;
    }, account("p"));
    expect(log).toEqual(["get in", "set in"]);
    expect(res.limit).toMatchObject({ message: FABLE, until: FABLE_UNTIL });
    expect(stored(repos)).toEqual(res);
  });

  test("a failed ask writes its error inside a transaction too", async () => {
    const repos = setup();
    const log = watched(repos);
    await refreshQuota(repos, async () => {
      log.length = 0;
      throw new Error("boom");
    }, account("p"));
    expect(log).toEqual(["get in", "set in"]);
  });
});

describe("refreshStale", () => {
  test("asks only the accounts whose numbers are older than staleMs, one after another", async () => {
    const repos = setup(["fresh", "old", "never", "edge"]);
    repos.status.set({ accountId: "fresh", quotaAt: NOW - 1000 });
    repos.status.set({ accountId: "old", quotaAt: NOW - 120_001 });
    repos.status.set({ accountId: "edge", quotaAt: NOW - 120_000 });
    const started: string[] = [];
    const releases: (() => void)[] = [];
    const fetch: UsageFetch = (a) => {
      started.push(a.id);
      return new Promise((r) => releases.push(() => r(RESPONSE)));
    };
    const done = refreshStale(repos, fetch, repos.accounts.list(), 120_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(started).toEqual(["old"]);
    releases[0]!();
    await vi.advanceTimersByTimeAsync(0);
    expect(started).toEqual(["old", "never"]);
    releases[1]!();
    await done;
    expect(started).toEqual(["old", "never"]);
    expect(stored(repos, "old")?.quotaAt).toBe(NOW);
    expect(stored(repos, "fresh")?.quotaAt).toBe(NOW - 1000);
  });

  test("one failing account does not stop the others", async () => {
    const repos = setup(["a", "b"]);
    const seen: string[] = [];
    await refreshStale(
      repos,
      async (a) => {
        seen.push(a.id);
        if (a.id === "a") throw new Error("x");
        return RESPONSE;
      },
      repos.accounts.list(),
      0,
    );
    expect(seen).toEqual(["a", "b"]);
    expect(stored(repos, "a")?.pollError).toBeDefined();
    expect(stored(repos, "b")?.fiveHour?.usedPct).toBe(15);
  });

  test("after a failed ask the account is not asked again for 5 minutes, then it is", async () => {
    const repos = setup(["a", "b"]);
    const seen: string[] = [];
    const fetch: UsageFetch = async (a) => {
      seen.push(a.id);
      if (a.id === "a") throw new Error("x");
      return RESPONSE;
    };
    await refreshStale(repos, fetch, repos.accounts.list(), 0);
    expect(stored(repos, "a")?.pollErrorAt).toBe(NOW);
    expect(seen).toEqual(["a", "b"]);

    vi.setSystemTime(NOW + POLL_BACKOFF_MS - 1);
    await refreshStale(repos, fetch, repos.accounts.list(), 0);
    expect(seen).toEqual(["a", "b", "b"]);

    vi.setSystemTime(NOW + POLL_BACKOFF_MS);
    await refreshStale(repos, fetch, repos.accounts.list(), 0);
    expect(seen).toEqual(["a", "b", "b", "a", "b"]);
  });

  test("uses the clock it is given for staleness and the backoff", async () => {
    const repos = setup(["a"]);
    repos.status.set({ accountId: "a", quotaAt: 1000 });
    const seen: string[] = [];
    const fetch: UsageFetch = async (a) => (seen.push(a.id), RESPONSE);
    await refreshStale(repos, fetch, repos.accounts.list(), 120_000, () => 2000);
    expect(seen).toEqual([]);
    await refreshStale(repos, fetch, repos.accounts.list(), 120_000, () => 1000 + 120_001);
    expect(seen).toEqual(["a"]);
    expect(stored(repos, "a")?.quotaAt).toBe(1000 + 120_001);
  });
});

describe("refreshQuota: pollErrorAt", () => {
  test("a failed, unreadable or timed-out ask sets pollErrorAt; a good answer clears it with pollError", async () => {
    const repos = setup();
    await refreshQuota(repos, async () => { throw new Error("x"); }, account("p"), () => 10);
    expect(stored(repos)?.pollErrorAt).toBe(10);
    await refreshQuota(repos, async () => ({ rate_limits_available: true, rate_limits: {} }), account("p"), () => 20);
    expect(stored(repos)?.pollErrorAt).toBe(20);
    const hung = refreshQuota(repos, () => new Promise(() => {}), account("p"), () => 30);
    await vi.advanceTimersByTimeAsync(POLL_TIMEOUT_MS);
    await hung;
    expect(stored(repos)?.pollErrorAt).toBe(30);
    await refreshQuota(repos, async () => RESPONSE, account("p"), () => 40);
    expect(stored(repos)?.pollErrorAt).toBeUndefined();
    expect(stored(repos)?.pollError).toBeUndefined();
  });
});

describe("markLimited", () => {
  test("reads the model and the reset time from Claude's text", () => {
    const repos = setup();
    markLimited(repos, "p", FABLE, NOW);
    expect(stored(repos)?.limit).toEqual({ message: FABLE, model: "Fable", until: FABLE_UNTIL, at: NOW });
  });

  test("keeps the numbers already stored", async () => {
    const repos = setup();
    await refreshQuota(repos, async () => RESPONSE, account("p"));
    markLimited(repos, "p", FABLE, NOW);
    expect(stored(repos)).toMatchObject({ fiveHour: { usedPct: 15 }, quotaAt: NOW, limit: { model: "Fable" } });
  });

  test("without a readable reset it uses the latest reset among full windows", async () => {
    const repos = setup();
    await refreshQuota(
      repos,
      async () =>
        withLimits({
          five_hour: { utilization: 100, resets_at: "2026-11-15T12:00:00Z" },
          model_scoped: [{ display_name: "Fable", utilization: 100, resets_at: "2026-11-20T00:00:00Z" }],
        }),
      account("p"),
    );
    markLimited(repos, "p", "rate limit exceeded", NOW);
    expect(stored(repos)?.limit).toEqual({ message: "rate limit exceeded", until: Date.parse("2026-11-20T00:00:00Z"), at: NOW });
  });

  test("ignores windows that are not full when falling back", async () => {
    const repos = setup();
    await refreshQuota(repos, async () => RESPONSE, account("p"));
    markLimited(repos, "p", "rate limit exceeded", NOW);
    expect(stored(repos)?.limit).toEqual({ message: "rate limit exceeded", at: NOW });
  });

  test("an account with no status yet gets one", () => {
    const repos = setup();
    markLimited(repos, "p", "rate limit exceeded", NOW);
    expect(stored(repos)).toEqual({ accountId: "p", limit: { message: "rate limit exceeded", at: NOW } });
  });

  test("the stored message is capped at 120 characters", () => {
    const repos = setup();
    markLimited(repos, "p", "y".repeat(500), NOW);
    expect(stored(repos)?.limit?.message).toBe("y".repeat(120));
  });
});

describe("QuotaPoller", () => {
  const INTERVAL = 60_000;

  test("polls now and every interval, never two accounts at once; stop ends it", async () => {
    const repos = setup(["p", "q"]);
    let running = 0;
    let overlap = false;
    const calls: string[] = [];
    const fetch: UsageFetch = async (a) => {
      calls.push(a.id);
      overlap ||= ++running > 1;
      await new Promise((r) => setTimeout(r, 10));
      running--;
      return RESPONSE;
    };
    const poller = new QuotaPoller(repos, fetch);
    poller.start(INTERVAL);
    await vi.advanceTimersByTimeAsync(100);
    expect(calls).toEqual(["p", "q"]);
    await vi.advanceTimersByTimeAsync(INTERVAL);
    expect(calls).toEqual(["p", "q", "p", "q"]);
    poller.stop();
    await vi.advanceTimersByTimeAsync(INTERVAL * 3);
    expect(calls.length).toBe(4);
    expect(overlap).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  test("a Gemini account marked not-logged-in is never asked (each ask opens a login tab); a Claude one still is", async () => {
    const repos = setup(["c"]);
    repos.accounts.insert(account("g", { provider: "antigravity" }));
    const loggedOut = { state: "not-logged-in" as const, detail: "agy is not logged in", checkedAt: 1 };
    repos.status.set({ accountId: "g", connection: loggedOut });
    repos.status.set({ accountId: "c", connection: { state: "not-logged-in", checkedAt: 1 } });
    const calls: string[] = [];
    const poller = new QuotaPoller(repos, async (a) => (calls.push(a.id), RESPONSE));
    poller.start(INTERVAL);
    await vi.advanceTimersByTimeAsync(INTERVAL * 3);
    poller.stop();
    expect(calls).toEqual(["c", "c", "c", "c"]);
    expect(repos.status.get("g")?.connection).toEqual(loggedOut);
  });

  test("a Gemini account is asked again once it is no longer marked not-logged-in (Check or Log in cleared it)", async () => {
    const repos = setup([]);
    repos.accounts.insert(account("g", { provider: "antigravity" }));
    repos.status.set({ accountId: "g", connection: { state: "not-logged-in", checkedAt: 1 } });
    const calls: string[] = [];
    const poller = new QuotaPoller(repos, async (a) => (calls.push(a.id), RESPONSE));
    poller.start(INTERVAL);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toEqual([]);
    repos.status.set({ accountId: "g", connection: { state: "connected", checkedAt: 2 } });
    await vi.advanceTimersByTimeAsync(INTERVAL);
    poller.stop();
    expect(calls).toEqual(["g"]);
  });

  test("accounts added later are picked up on the next tick", async () => {
    const repos = setup(["p"]);
    const calls: string[] = [];
    const poller = new QuotaPoller(repos, async (a) => (calls.push(a.id), RESPONSE));
    poller.start(INTERVAL);
    await vi.advanceTimersByTimeAsync(0);
    repos.accounts.insert(account("late"));
    await vi.advanceTimersByTimeAsync(INTERVAL);
    expect(calls).toEqual(["p", "p", "late"]);
    poller.stop();
  });

  test("an account whose ask failed is asked again only after 5 minutes", async () => {
    const repos = setup(["p", "q"]);
    let fail = true;
    const calls: string[] = [];
    const poller = new QuotaPoller(repos, async (a) => {
      calls.push(a.id);
      if (a.id === "p" && fail) throw new Error("spawn claude ENOENT");
      return RESPONSE;
    });
    poller.start(INTERVAL);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toEqual(["p", "q"]);
    expect(stored(repos)?.pollError).toBe("Could not get quota: spawn claude ENOENT");
    calls.length = 0;
    await vi.advanceTimersByTimeAsync(POLL_BACKOFF_MS - INTERVAL); // ticks at +1..+4 minutes
    expect(calls.filter((c) => c === "p")).toEqual([]);
    expect(calls.filter((c) => c === "q").length).toBe(4);
    fail = false;
    await vi.advanceTimersByTimeAsync(INTERVAL); // +5 minutes
    expect(calls.filter((c) => c === "p")).toEqual(["p"]);
    expect(stored(repos)?.pollError).toBeUndefined();
    poller.stop();
  });

  test("stop aborts the ask in flight and writes nothing afterwards", async () => {
    const repos = setup(["p", "q"]);
    const signals: AbortSignal[] = [];
    let release!: (v: unknown) => void;
    const poller = new QuotaPoller(repos, (_a, signal) => {
      signals.push(signal);
      return new Promise((r) => (release = r));
    });
    poller.start(INTERVAL);
    await vi.advanceTimersByTimeAsync(0);
    expect(signals.length).toBe(1);
    expect(signals[0]!.aborted).toBe(false);
    poller.stop();
    expect(signals[0]!.aborted).toBe(true);
    release(RESPONSE);
    await vi.advanceTimersByTimeAsync(INTERVAL * 2);
    expect(signals.length).toBe(1); // q is never asked
    expect(repos.status.list()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  test("stop aborts even an ask that ignores its signal", async () => {
    const repos = setup(["p"]);
    const poller = new QuotaPoller(repos, () => new Promise(() => {}));
    poller.start(INTERVAL);
    await vi.advanceTimersByTimeAsync(1000);
    poller.stop();
    await vi.advanceTimersByTimeAsync(POLL_TIMEOUT_MS * 2);
    expect(repos.status.list()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  test("timers never keep the process alive", () => {
    const repos = setup([]);
    const unref = vi.fn();
    const real = globalThis.setTimeout;
    const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) => {
      const t = real(fn, ms) as unknown as { unref: () => void };
      const orig = t.unref.bind(t);
      t.unref = () => (unref(), orig());
      return t;
    }) as unknown as typeof setTimeout);
    const poller = new QuotaPoller(repos, async () => RESPONSE);
    poller.start(INTERVAL);
    return vi.advanceTimersByTimeAsync(0).then(() => {
      expect(unref).toHaveBeenCalled();
      poller.stop();
      spy.mockRestore();
    });
  });

  test("start twice does not double the polling", async () => {
    const repos = setup(["p"]);
    const calls: string[] = [];
    const poller = new QuotaPoller(repos, async (a) => (calls.push(a.id), RESPONSE));
    poller.start(INTERVAL);
    poller.start(INTERVAL);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toEqual(["p"]);
    poller.stop();
  });
});


describe("refreshQuota: Gemini accounts", () => {
  const AGY = JSON.parse(fs.readFileSync(new URL("./fixtures/agy-usage.json", import.meta.url), "utf8")) as unknown;

  test("an antigravity answer is read as agy's, and stored as the weekly window", async () => {
    const repos = createRepos(openDb(":memory:"));
    repos.accounts.insert(account("g", { provider: "antigravity" }));
    const res = await refreshQuota(repos, async () => AGY, repos.accounts.get("g")!, () => NOW);
    expect(res.sevenDay!.usedPct).toBeCloseTo(2.8367996, 5);
    expect(res.sevenDay!.resetsAt).toBe(Date.parse("2026-12-14T08:15:49Z"));
    expect(res.fiveHour).toBeUndefined();
    expect(res.pollError).toBeUndefined();
    expect(stored(repos, "g")!.quotaAt).toBe(NOW);
  });

  test("a claude account through the same provider fetch is unchanged, and each account gets its own provider's ask", async () => {
    const repos = createRepos(openDb(":memory:"));
    repos.accounts.insert(account("c"));
    repos.accounts.insert(account("g", { provider: "antigravity" }));
    const asked: string[] = [];
    const fetch = createProviderFetch({
      claude: async (a) => (asked.push(`claude:${a.id}`), RESPONSE),
      agy: async (a) => (asked.push(`agy:${a.id}`), AGY),
    });
    const c = await refreshQuota(repos, fetch, repos.accounts.get("c")!, () => NOW);
    await refreshQuota(repos, fetch, repos.accounts.get("g")!, () => NOW);
    expect(asked).toEqual(["claude:c", "agy:g"]);
    expect(c.fiveHour).toEqual({ usedPct: 15, resetsAt: Date.parse("2026-11-15T12:00:00Z") });
    expect(c.sevenDay).toEqual({ usedPct: 2, resetsAt: Date.parse("2026-11-22T18:00:00Z") });
  });

  test("an answer with no numbers says so in agy's words, and keeps old numbers", async () => {
    const repos = createRepos(openDb(":memory:"));
    repos.accounts.insert(account("g", { provider: "antigravity" }));
    const a = repos.accounts.get("g")!;
    await refreshQuota(repos, async () => AGY, a, () => NOW);
    const res = await refreshQuota(repos, async () => ({ status: "ERROR" }), a, () => NOW + 1);
    expect(res.pollError).toBe("agy gave no quota numbers (not logged in?)");
    expect(res.sevenDay).toBeDefined();
  });

  test("an ask that fails with 'agy is not logged in' marks the account not-logged-in; a later good answer clears it", async () => {
    const repos = createRepos(openDb(":memory:"));
    repos.accounts.insert(account("g", { provider: "antigravity" }));
    const a = repos.accounts.get("g")!;
    const res = await refreshQuota(repos, async () => Promise.reject(new Error("agy is not logged in")), a, () => NOW);
    expect(res.pollError).toBe("Could not get quota: agy is not logged in");
    expect(stored(repos, "g")!.connection).toEqual({ state: "not-logged-in", detail: "agy is not logged in", checkedAt: NOW });
    await refreshQuota(repos, async () => AGY, a, () => NOW + 1);
    expect(stored(repos, "g")!.connection).toEqual({ state: "connected", checkedAt: NOW + 1 });
  });

  test("another failed ask leaves the connection alone", async () => {
    const repos = createRepos(openDb(":memory:"));
    repos.accounts.insert(account("g", { provider: "antigravity" }));
    await refreshQuota(repos, async () => Promise.reject(new Error("agy exited with code 1")), repos.accounts.get("g")!, () => NOW);
    expect(stored(repos, "g")!.connection).toBeUndefined();
  });

  test("a missing CLI is a failed ask with its name", async () => {
    const repos = createRepos(openDb(":memory:"));
    repos.accounts.insert(account("g", { provider: "antigravity" }));
    repos.accounts.insert(account("c"));
    const fetch = createProviderFetch({ claude: async () => RESPONSE });
    expect((await refreshQuota(repos, fetch, repos.accounts.get("g")!, () => NOW)).pollError).toBe("Could not get quota: agy not installed");
    const onlyAgy = createProviderFetch({ agy: async () => AGY });
    expect((await refreshQuota(repos, onlyAgy, repos.accounts.get("c")!, () => NOW)).pollError).toBe("Could not get quota: claude not installed");
  });
});

describe("QuotaPoller: providers without a CLI", () => {
  test("accounts of a provider with no fetcher are not asked and get no pollError", async () => {
    const repos = createRepos(openDb(":memory:"));
    repos.accounts.insert(account("c"));
    repos.accounts.insert(account("g", { provider: "antigravity" }));
    const asked: string[] = [];
    const fetch = createProviderFetch({ agy: async (a) => (asked.push(a.id), JSON.parse(fs.readFileSync(new URL("./fixtures/agy-usage.json", import.meta.url), "utf8"))) });
    expect(fetch.has("claude")).toBe(false);
    expect(fetch.has("antigravity")).toBe(true);
    const poller = new QuotaPoller(repos, fetch);
    poller.start(60_000);
    await vi.advanceTimersByTimeAsync(100);
    poller.stop();
    expect(asked).toEqual(["g"]);
    expect(stored(repos, "c")).toBeUndefined();
    expect(stored(repos, "g")!.sevenDay).toBeDefined();
    expect(stored(repos, "g")!.pollError).toBeUndefined();
  });
});

describe("Cursor accounts", () => {
  // The panel text as the Cursor ask answers it (escapes already turned into line breaks).
  const PANEL = fs.readFileSync(new URL("./fixtures/cursor-usage-panel.txt", import.meta.url), "utf8");
  const JAN7 = new Date(2027, 0, 7).getTime(); // NOW is in November 2026: the next Jan 7, local midnight
  const cursorRepos = (ids: string[] = []) => {
    const repos = setup(ids);
    repos.accounts.insert(account("u", { provider: "cursor" }));
    return repos;
  };
  const MIN = 60_000;

  test("the panel is read as Cursor's: Included, Auto and API rows and the on-demand setting are stored", async () => {
    const repos = cursorRepos();
    const res = await refreshQuota(repos, createProviderFetch({ agent: async () => PANEL }), repos.accounts.get("u")!, () => NOW);
    expect(res.models).toEqual([
      { name: "Included", usedPct: 1, resetsAt: JAN7 },
      { name: "Auto", usedPct: 1, resetsAt: JAN7 },
      { name: "API", usedPct: 0, resetsAt: JAN7 },
    ]);
    expect(res.onDemand).toBe(false);
    expect(res.quotaAt).toBe(NOW);
    expect(res.pollError).toBeUndefined();
    expect(res.limit).toBeUndefined();
    const on = await refreshQuota(repos, async () => PANEL.replace("Disabled", "Enabled"), repos.accounts.get("u")!, () => NOW + 1);
    expect(on.onDemand).toBe(true);
    const none = await refreshQuota(repos, async () => "Included 2% used", repos.accounts.get("u")!, () => NOW + 2);
    expect(none.onDemand).toBeUndefined();
  });

  test("Included at 100 % with on-demand off: limited until the reset", async () => {
    const repos = cursorRepos();
    const res = await refreshQuota(repos, async () => PANEL.replace("Included        1% used", "Included        100% used"), repos.accounts.get("u")!, () => NOW);
    expect(res.limit).toEqual({ message: "Out of included Cursor usage", until: JAN7, at: NOW });
  });

  test("an answer that is not the panel keeps the old numbers and says the usage could not be read", async () => {
    const repos = cursorRepos();
    const a = repos.accounts.get("u")!;
    await refreshQuota(repos, async () => PANEL, a, () => NOW);
    const res = await refreshQuota(repos, async () => "Usage\nsomething else", a, () => NOW + 1);
    expect(res.pollError).toBe("Could not read Cursor usage");
    expect(res.models).toHaveLength(3);
    expect(res.onDemand).toBe(false);
  });

  test("an ask that fails with 'agent is not logged in' marks the account not-logged-in; a later good answer clears it", async () => {
    const repos = cursorRepos();
    const a = repos.accounts.get("u")!;
    const res = await refreshQuota(repos, async () => Promise.reject(new Error("agent is not logged in")), a, () => NOW);
    expect(res.pollError).toBe("Could not get quota: agent is not logged in");
    expect(stored(repos, "u")!.connection).toEqual({ state: "not-logged-in", detail: "agent is not logged in", checkedAt: NOW });
    await refreshQuota(repos, async () => PANEL, a, () => NOW + 1);
    expect(stored(repos, "u")!.connection).toEqual({ state: "connected", checkedAt: NOW + 1 });
  });

  test("a Claude account rejecting with agent's words is not marked logged out (only the account's own CLI says so)", async () => {
    const repos = setup(["c"]);
    await refreshQuota(repos, async () => Promise.reject(new Error("agent is not logged in")), repos.accounts.get("c")!, () => NOW);
    expect(stored(repos, "c")!.connection).toBeUndefined();
  });

  test("on-demand on and Included at 100 %: a run's rate-limit error does not block until the monthly reset (the usual 60 minutes), and a good read frees it", async () => {
    const repos = cursorRepos();
    const a = repos.accounts.get("u")!;
    const onDemandFull = PANEL.replace("Included        1% used", "Included        100% used").replace("Disabled", "Enabled");
    const read = await refreshQuota(repos, async () => onDemandFull, a, () => NOW);
    expect(read.limit).toBeUndefined();
    expect(read.onDemand).toBe(true);
    markLimited(repos, "u", "429 Too Many Requests", NOW + 1);
    expect(stored(repos, "u")!.limit).toEqual({ message: "429 Too Many Requests", at: NOW + 1 }); // no `until` from the full Included window
    // an until that is set (as before the fix, or by another message) is cleared by the next panel read that is not blocked
    repos.status.set({ ...stored(repos, "u")!, limit: { message: "429", until: JAN7, at: NOW + 1 } });
    const after = await refreshQuota(repos, async () => onDemandFull, a, () => NOW + 2);
    expect(after.limit).toBeUndefined();
  });

  test("on-demand off and Included at 100 %: a limited run still waits for the reset", async () => {
    const repos = cursorRepos();
    await refreshQuota(repos, async () => PANEL.replace("Included        1% used", "Included        100% used"), repos.accounts.get("u")!, () => NOW);
    markLimited(repos, "u", "429 Too Many Requests", NOW + 1);
    expect(stored(repos, "u")!.limit).toMatchObject({ until: JAN7 });
  });

  test("the ask has 45 s (it starts agent's screen), not the 15 s of the others", async () => {
    expect(CURSOR_POLL_TIMEOUT_MS).toBe(45_000);
    const repos = cursorRepos();
    let signal: AbortSignal | undefined;
    const pending = refreshQuota(repos, (_a, s) => ((signal = s), new Promise(() => {})), repos.accounts.get("u")!);
    await vi.advanceTimersByTimeAsync(POLL_TIMEOUT_MS + 1);
    expect(signal!.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(CURSOR_POLL_TIMEOUT_MS - POLL_TIMEOUT_MS);
    expect(signal!.aborted).toBe(true);
    expect((await pending).pollError).toBe("Could not get quota: timed out");
  });

  test("the poller asks Cursor at most every 15 minutes, while Claude is asked every minute", async () => {
    expect(CURSOR_ASK_EVERY_MS).toBe(15 * MIN);
    const repos = cursorRepos(["c"]);
    const calls: string[] = [];
    const fetch = createProviderFetch({ claude: async (a) => (calls.push(a.id), RESPONSE), agent: async (a) => (calls.push(a.id), PANEL) });
    const poller = new QuotaPoller(repos, fetch);
    poller.start(MIN);
    await vi.advanceTimersByTimeAsync(100);
    expect(calls).toEqual(["c", "u"]);
    await vi.advanceTimersByTimeAsync(14 * MIN);
    expect(calls.filter((x) => x === "u")).toHaveLength(1);
    expect(calls.filter((x) => x === "c")).toHaveLength(15);
    await vi.advanceTimersByTimeAsync(MIN);
    expect(calls.filter((x) => x === "u")).toHaveLength(2);
    poller.stop();
  });

  test("an ask made elsewhere (Check, a run) counts: the poller waits 15 minutes from it", async () => {
    const repos = cursorRepos();
    repos.status.set({ accountId: "u", quotaAt: NOW - 5 * MIN });
    const calls: string[] = [];
    const poller = new QuotaPoller(repos, async (a) => (calls.push(a.id), PANEL));
    poller.start(MIN);
    await vi.advanceTimersByTimeAsync(9 * MIN);
    expect(calls).toEqual([]);
    await vi.advanceTimersByTimeAsync(MIN + 100);
    expect(calls).toEqual(["u"]);
    poller.stop();
  });

  test("a failed ask is not repeated for 15 minutes either", async () => {
    const repos = cursorRepos();
    const calls: string[] = [];
    const poller = new QuotaPoller(repos, async (a) => (calls.push(a.id), "not the panel"));
    poller.start(MIN);
    await vi.advanceTimersByTimeAsync(14 * MIN);
    expect(calls).toEqual(["u"]);
    await vi.advanceTimersByTimeAsync(MIN + 100);
    expect(calls).toEqual(["u", "u"]);
    poller.stop();
  });

  test("an account marked not-logged-in is never asked by the poller", async () => {
    const repos = cursorRepos();
    repos.status.set({ accountId: "u", connection: { state: "not-logged-in", detail: "agent is not logged in", checkedAt: 1 } });
    const calls: string[] = [];
    const poller = new QuotaPoller(repos, async (a) => (calls.push(a.id), PANEL));
    poller.start(MIN);
    await vi.advanceTimersByTimeAsync(40 * MIN);
    poller.stop();
    expect(calls).toEqual([]);
  });

  test("refreshStale (before a run) also leaves Cursor alone for 15 minutes after an ask or a failure", async () => {
    const repos = cursorRepos();
    const a = repos.accounts.get("u")!;
    const calls: string[] = [];
    const fetch: UsageFetch = async (x) => (calls.push(x.id), PANEL);
    repos.status.set({ accountId: "u", quotaAt: NOW - 10 * MIN });
    await refreshStale(repos, fetch, [a], 2 * MIN, () => NOW);
    expect(calls).toEqual([]);
    repos.status.set({ accountId: "u", quotaAt: NOW - 16 * MIN });
    await refreshStale(repos, fetch, [a], 2 * MIN, () => NOW);
    expect(calls).toEqual(["u"]);
    repos.status.set({ accountId: "u", quotaAt: NOW - 20 * MIN, pollError: "x", pollErrorAt: NOW - 10 * MIN });
    await refreshStale(repos, fetch, [a], 2 * MIN, () => NOW);
    expect(calls).toEqual(["u"]);
  });
});

describe("API gateway accounts", () => {
  const KEY_INFO = JSON.parse(fs.readFileSync(new URL("./fixtures/gateway-key-info.json", import.meta.url), "utf8")) as { info: Record<string, unknown> };
  const info = (week: number, month: number) => ({ ...KEY_INFO, info: { ...KEY_INFO.info, budget_limits_usage: { "7d": { current_spend: week }, "30d": { current_spend: month } } } });
  const WEEK_END = Date.parse("2026-12-13T17:00:00+00:00");
  const MONTH_END = Date.parse("2026-12-31T17:00:00+00:00");
  const MIN = 60_000;
  const gwRepos = (ids: string[] = []) => {
    const repos = setup(ids);
    repos.accounts.insert(account("g", { provider: "gateway", baseUrl: "https://llm.example.com", model: "deepseek-flash" }));
    return repos;
  };

  test("the answer is read as /key/info: Week and Month budgets with dollars, not Claude's rate limits", async () => {
    const repos = gwRepos();
    const res = await refreshQuota(repos, createProviderFetch({ claude: async () => RESPONSE, gateway: async () => info(1, 2.5) }), repos.accounts.get("g")!, () => NOW);
    expect(res.sevenDay).toEqual({ usedPct: 25, resetsAt: WEEK_END, spentUsd: 1, budgetUsd: 4 });
    expect(res.models).toEqual([{ name: "Month", usedPct: 25, resetsAt: MONTH_END, spentUsd: 2.5, budgetUsd: 10 }]);
    expect(res.fiveHour).toBeUndefined();
    expect(res.quotaAt).toBe(NOW);
    expect(res.limit).toBeUndefined();
  });

  test("a budget used up limits the account until its reset; a later read under budget frees it", async () => {
    const repos = gwRepos();
    const a = repos.accounts.get("g")!;
    const full = await refreshQuota(repos, async () => info(4, 2), a, () => NOW);
    expect(full.limit).toEqual({ message: "Out of weekly budget", until: WEEK_END, at: NOW });
    const freed = await refreshQuota(repos, async () => info(1, 2), a, () => NOW + 1);
    expect(freed.limit).toBeUndefined();
  });

  test("an answer that is not /key/info keeps the old numbers and says the numbers could not be read", async () => {
    const repos = gwRepos();
    const a = repos.accounts.get("g")!;
    await refreshQuota(repos, async () => info(1, 2), a, () => NOW);
    const res = await refreshQuota(repos, async () => ({ info: { budget_limits: [] } }), a, () => NOW + 1);
    expect(res.pollError).toBe("The gateway reports no budgets for this key");
    expect(res.sevenDay?.usedPct).toBe(25);
  });

  test("no saved key marks the account not-logged-in with the no-key text; a good answer clears it", async () => {
    const repos = gwRepos();
    const a = repos.accounts.get("g")!;
    const res = await refreshQuota(repos, async () => Promise.reject(new Error(NO_KEY)), a, () => NOW);
    expect(res.pollError).toBe(`Could not get quota: ${NO_KEY}`);
    expect(stored(repos, "g")!.connection).toEqual({ state: "not-logged-in", detail: NO_KEY, checkedAt: NOW });
    await refreshQuota(repos, async () => info(1, 2), a, () => NOW + 1);
    expect(stored(repos, "g")!.connection).toEqual({ state: "connected", checkedAt: NOW + 1 });
  });

  test("a refused key is a connection error with the refusal text; a good answer clears it", async () => {
    const repos = gwRepos();
    const a = repos.accounts.get("g")!;
    await refreshQuota(repos, async () => Promise.reject(new Error(GATEWAY_REFUSED)), a, () => NOW);
    expect(stored(repos, "g")!.connection).toEqual({ state: "error", detail: GATEWAY_REFUSED, checkedAt: NOW });
    await refreshQuota(repos, async () => info(1, 2), a, () => NOW + 1);
    expect(stored(repos, "g")!.connection).toEqual({ state: "connected", checkedAt: NOW + 1 });
  });

  test("a Check error (did not answer, could not get the usage) is cleared by the next good gateway answer; a Claude account's error is not", async () => {
    const repos = gwRepos(["c"]);
    const a = repos.accounts.get("g")!;
    for (const detail of ["The gateway did not answer in 15 s", "Could not get the gateway's usage"]) {
      repos.status.set({ accountId: "g", connection: { state: "error", detail, checkedAt: NOW - 1 } });
      await refreshQuota(repos, async () => info(1, 2), a, () => NOW);
      expect(stored(repos, "g")!.connection).toEqual({ state: "connected", checkedAt: NOW });
    }
    repos.status.set({ accountId: "c", connection: { state: "error", detail: "Could not read the output of claude auth status", checkedAt: NOW - 1 } });
    await refreshQuota(repos, async () => RESPONSE, repos.accounts.get("c")!, () => NOW);
    expect(stored(repos, "c")!.connection?.state).toBe("error");
  });

  test("any other failure keeps the connection as it was", async () => {
    const repos = gwRepos();
    const a = repos.accounts.get("g")!;
    await refreshQuota(repos, async () => Promise.reject(new Error("Could not get the gateway's usage")), a, () => NOW);
    expect(stored(repos, "g")!.connection).toBeUndefined();
    expect(stored(repos, "g")!.pollError).toBe("Could not get quota: Could not get the gateway's usage");
  });

  test("a Claude account rejecting with the gateway's words is not touched (only the gateway's own ask says so)", async () => {
    const repos = setup(["c"]);
    await refreshQuota(repos, async () => Promise.reject(new Error(NO_KEY)), repos.accounts.get("c")!, () => NOW);
    expect(stored(repos, "c")!.connection).toBeUndefined();
  });

  test("the poller asks a gateway account at most every 5 minutes; a not-logged-in one is still asked (a saved key shows up by itself)", async () => {
    const repos = gwRepos(["c"]);
    const calls: string[] = [];
    const fetch = createProviderFetch({ claude: async (a) => (calls.push(a.id), RESPONSE), gateway: async (a) => (calls.push(a.id), info(1, 2)) });
    repos.status.set({ accountId: "g", connection: { state: "not-logged-in", detail: NO_KEY, checkedAt: 1 } });
    const poller = new QuotaPoller(repos, fetch);
    poller.start(MIN);
    await vi.advanceTimersByTimeAsync(100);
    expect(calls).toEqual(["c", "g"]);
    await vi.advanceTimersByTimeAsync(4 * MIN);
    expect(calls.filter((x) => x === "g")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(MIN);
    expect(calls.filter((x) => x === "g")).toHaveLength(2);
    expect(stored(repos, "g")!.connection).toMatchObject({ state: "connected" });
    poller.stop();
  });

  test("without a gateway ask the poller leaves the account alone", async () => {
    const repos = gwRepos();
    const calls: string[] = [];
    const poller = new QuotaPoller(repos, createProviderFetch({ claude: async (a) => (calls.push(a.id), RESPONSE) }));
    poller.start(MIN);
    await vi.advanceTimersByTimeAsync(10 * MIN);
    poller.stop();
    expect(calls).toEqual([]);
  });
});
