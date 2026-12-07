import { describe, test, expect, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import { AGY_NOT_FOUND, childEnv } from "../accounts/env.js";
import { checkAccount, mergeChecked } from "./connection.js";
import type { ConnectionState, Account } from "../types.js";

type ExecResult = { code: number; stdout: string };

function deps(o: { which?: (c: string) => string | null; exec?: () => Promise<ExecResult> } = {}) {
  const execCalls: { cmd: string; args: string[]; env: Record<string, string> }[] = [];
  return {
    execCalls,
    deps: {
      which: o.which ?? ((c: string) => `/bin/${c}`),
      exec: async (cmd: string, args: string[], env: Record<string, string>) => {
        execCalls.push({ cmd, args, env });
        return o.exec ? o.exec() : { code: 0, stdout: JSON.stringify({ loggedIn: true, subscriptionType: "max" }) };
      },
    },
  };
}
const account = (p: Partial<Account>): Account => ({ id: "p", name: "P", accepting: false, allowedDirs: [], reservePct: 90, ...p });

test.each<[string, Parameters<typeof deps>[0], ConnectionState, string | undefined]>([
  ["subscription, claude not installed", { which: () => null }, "not-installed", "The claude command was not found on the PATH or in ~/.local/bin, /opt/homebrew/bin, /usr/local/bin, /usr/bin or /bin"],
  ["subscription, logged in", {}, "connected", "max"],
  ["subscription, not logged in", { exec: async () => ({ code: 1, stdout: JSON.stringify({ loggedIn: false }) }) }, "not-logged-in", undefined],
  ["subscription, garbage output", { exec: async () => ({ code: 1, stdout: "oops" }) }, "error", undefined],
])("%s", async (_name, o, state, detail) => {
  const status = await checkAccount(account({}), deps(o).deps);
  expect(status.state).toBe(state);
  if (detail !== undefined) expect(status.detail).toContain(detail);
  expect(status.checkedAt).toEqual(expect.any(Number));
});

test("subscription calls `claude auth status --json` and drops CLAUDE_CONFIG_DIR when using ~/.claude", async () => {
  const d = deps();
  await checkAccount(account({ configDir: path.join(os.homedir(), ".claude") }), d.deps);
  await checkAccount(account({ configDir: "/cfg/b" }), d.deps);
  expect(d.execCalls[0]).toMatchObject({ cmd: "/bin/claude", args: ["auth", "status", "--json"] });
  expect("CLAUDE_CONFIG_DIR" in d.execCalls[0]!.env).toBe(false);
  expect(d.execCalls[1]!.env.CLAUDE_CONFIG_DIR).toBe("/cfg/b");
});

test("`claude auth status` gets the shared child environment: no login override, no session identity", async () => {
  const saved = { ...process.env };
  try {
    Object.assign(process.env, { CLAUDE_CODE_OAUTH_TOKEN: "o", ANTHROPIC_API_KEY: "k", CLAUDE_CODE_USE_BEDROCK: "1", CLAUDECODE: "1", AOLANGAI_RUN_ID: "4" });
    const d = deps();
    const a = account({ configDir: "/cfg/b" });
    await checkAccount(a, d.deps);
    const env = d.execCalls[0]!.env;
    for (const k of ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "CLAUDE_CODE_USE_BEDROCK", "CLAUDECODE", "AOLANGAI_RUN_ID"]) expect(env[k]).toBeUndefined();
    expect(env).toEqual(childEnv(process.env, a));
  } finally {
    process.env = saved;
  }
});

test("a check that sees a login, or fails, keeps a no-plan mark; logged out or not installed replaces it", () => {
  const noPlan = { state: "no-plan" as const, detail: "payment past due", checkedAt: 1 };
  expect(mergeChecked(noPlan, { state: "connected", detail: "pro", checkedAt: 2 })).toEqual(noPlan);
  expect(mergeChecked(noPlan, { state: "error", detail: "timed out", checkedAt: 2 })).toEqual(noPlan);
  expect(mergeChecked(noPlan, { state: "not-logged-in", checkedAt: 2 })).toEqual({ state: "not-logged-in", checkedAt: 2 });
  expect(mergeChecked(noPlan, { state: "not-installed", checkedAt: 2 })).toEqual({ state: "not-installed", checkedAt: 2 });
  expect(mergeChecked(undefined, { state: "connected", checkedAt: 2 })).toEqual({ state: "connected", checkedAt: 2 });
  expect(mergeChecked({ state: "error", checkedAt: 1 }, { state: "connected", checkedAt: 2 })).toEqual({ state: "connected", checkedAt: 2 });
});

describe("antigravity accounts", () => {
  const gemini = account({ provider: "antigravity" });
  const usage = (answer: () => Promise<unknown>) => ({ agyUsage: async () => answer() });
  const withAgy = (which: (c: string) => string | null, u: () => Promise<unknown>) => ({ ...deps({ which }).deps, ...usage(u), limitMs: 50 });
  const GOOD = { command: { data: { groups: [{ name: "Gemini Models", buckets: [{ remaining_fraction: 0.9, reset_time: "2026-12-14T08:15:49Z" }] }] } } };

  test("no agy: not installed, and claude is not looked for", async () => {
    const asked: string[] = [];
    const which = (c: string) => (asked.push(c), null);
    const status = await checkAccount(gemini, withAgy(which, async () => GOOD));
    expect(status).toMatchObject({ state: "not-installed", detail: AGY_NOT_FOUND });
    expect(asked).toEqual(["agy"]);
  });

  test("a quota answer with numbers: connected as Gemini, no claude needed", async () => {
    const status = await checkAccount(gemini, withAgy((c) => (c === "agy" ? "/bin/agy" : null), async () => GOOD));
    expect(status).toMatchObject({ state: "connected", detail: "Gemini" });
  });

  test("an answer that never comes: an error that says what to do, after the default limit of 15 s", async () => {
    vi.useFakeTimers();
    try {
      const { limitMs: _l, ...d } = withAgy(() => "/bin/agy", () => new Promise(() => {}));
      const pending = checkAccount(gemini, d);
      await vi.advanceTimersByTimeAsync(14_999);
      let settled = false;
      void pending.then(() => (settled = true));
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const status = await pending;
      expect(status.state).toBe("error");
      expect(status.detail).toBe("agy did not answer in 15 s (not logged in? Run agy in Terminal to log in)");
    } finally {
      vi.useRealTimers();
    }
  });

  test("an ask that rejects when aborted, like the real fetcher, still gives the timeout text", async () => {
    const abortingAsk = (_a: Account, signal: AbortSignal) =>
      new Promise<unknown>((_res, rej) => signal.addEventListener("abort", () => rej(new Error("The quota check was cancelled")), { once: true }));
    const status = await checkAccount(gemini, { ...deps({ which: () => "/bin/agy" }).deps, agyUsage: abortingAsk, limitMs: 20 });
    expect(status.state).toBe("error");
    expect(status.detail).toMatch(/^agy did not answer in \d+ s \(not logged in\? Run agy in Terminal to log in\)$/);
  });

  test("the ask is aborted when the limit passes", async () => {
    let signal: AbortSignal | undefined;
    await checkAccount(gemini, { ...deps({ which: () => "/bin/agy" }).deps, agyUsage: (_a, s) => ((signal = s), new Promise(() => {})), limitMs: 20 });
    expect(signal!.aborted).toBe(true);
  });

  test("another failure carries its message", async () => {
    const status = await checkAccount(gemini, withAgy(() => "/bin/agy", async () => Promise.reject(new Error("agy exited with code 1"))));
    expect(status).toMatchObject({ state: "error", detail: "agy exited with code 1" });
  });

  test("agy is not logged in: the state is not-logged-in, so the lane offers Log in", async () => {
    const status = await checkAccount(gemini, withAgy(() => "/bin/agy", async () => Promise.reject(new Error("agy is not logged in"))));
    expect(status.state).toBe("not-logged-in");
  });

  test("the timeout text names the limit in use, in seconds", async () => {
    const hang = () => new Promise<unknown>(() => {});
    expect((await checkAccount(gemini, { ...withAgy(() => "/bin/agy", hang), limitMs: 20 })).detail).toBe("agy did not answer in 0 s (not logged in? Run agy in Terminal to log in)");
    expect((await checkAccount(gemini, { ...withAgy(() => "/bin/agy", hang), limitMs: 1500 })).detail).toBe("agy did not answer in 2 s (not logged in? Run agy in Terminal to log in)");
  });

  test("an answer without numbers is an error that points at the login", async () => {
    const status = await checkAccount(gemini, withAgy(() => "/bin/agy", async () => ({ status: "ERROR" })));
    expect(status.state).toBe("error");
    expect(status.detail).toBe("agy gave no quota numbers (not logged in?)");
  });

  test("no usage ask wired: an error, never a throw", async () => {
    const status = await checkAccount(gemini, deps({ which: () => "/bin/agy" }).deps);
    expect(status.state).toBe("error");
  });
});
