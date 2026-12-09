import { describe, test, expect, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import { AGENT_NOT_FOUND, AGENT_NOT_LOGGED_IN, AGY_NOT_FOUND, CLAUDE_NOT_FOUND, GATEWAY_REFUSED, NO_KEY, childEnv } from "../accounts/env.js";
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

describe("cursor accounts", () => {
  const cursor = account({ provider: "cursor" });
  // `agent status --format json` as it is printed (the user fields of a logged-in answer replaced).
  const LOGGED_IN = JSON.stringify({ status: "authenticated", isAuthenticated: true, hasAccessToken: true, hasRefreshToken: true, userInfo: { email: "someone@example.com", userId: 1, firstName: "A", lastName: "B" } }, null, 2);
  const LOGGED_OUT = JSON.stringify({ status: "unauthenticated", isAuthenticated: false, hasAccessToken: false, hasRefreshToken: false, message: "Not logged in" }, null, 2);
  const withAgent = (stdout: string, code = 0) => deps({ which: (c) => (c === "agent" ? "/bin/agent" : null), exec: async () => ({ code, stdout }) });

  test("no agent: not installed, and nothing else is looked for", async () => {
    const asked: string[] = [];
    const status = await checkAccount(cursor, deps({ which: (c) => (asked.push(c), null) }).deps);
    expect(status).toMatchObject({ state: "not-installed", detail: AGENT_NOT_FOUND });
    expect(asked).toEqual(["agent"]);
  });

  test("runs `agent status --format json` without a Claude config dir or a Cursor key, and a login is connected; the e-mail is never kept", async () => {
    const saved = { ...process.env };
    try {
      Object.assign(process.env, { CURSOR_API_KEY: "k", GROK_BUILD_API_KEY: "g", CURSOR_API_ENDPOINT: "e" });
      const d = withAgent(LOGGED_IN);
      const status = await checkAccount({ ...cursor, configDir: "/cfg" }, d.deps);
      expect(status).toEqual({ state: "connected", detail: "Cursor", checkedAt: expect.any(Number) });
      expect(JSON.stringify(status)).not.toContain("example.com");
      expect(d.execCalls[0]).toMatchObject({ cmd: "/bin/agent", args: ["status", "--format", "json"] });
      for (const k of ["CLAUDE_CONFIG_DIR", "CURSOR_API_KEY", "GROK_BUILD_API_KEY", "CURSOR_API_ENDPOINT"]) expect(d.execCalls[0]!.env[k]).toBeUndefined();
    } finally {
      process.env = saved;
    }
  });

  test("logged out is not-logged-in, so the lane offers Log in", async () => {
    expect((await checkAccount(cursor, withAgent(LOGGED_OUT).deps)).state).toBe("not-logged-in");
  });

  test("the plain text answers are read too", async () => {
    expect((await checkAccount(cursor, withAgent("Not logged in\n").deps)).state).toBe("not-logged-in");
    expect((await checkAccount(cursor, withAgent("\u2713 Logged in as someone@example.com\n").deps))).toMatchObject({ state: "connected", detail: "Cursor" });
  });

  test("anything else is an error that names the command", async () => {
    for (const out of ["", "oops", JSON.stringify({ status: "weird" }), "[]"]) {
      expect(await checkAccount(cursor, withAgent(out, 1).deps)).toMatchObject({ state: "error", detail: "Could not read the output of agent status" });
    }
  });

  test("an answer that never comes is an error after the limit (15 s by default)", async () => {
    vi.useFakeTimers();
    try {
      const d = { which: () => "/bin/agent", exec: () => new Promise<ExecResult>(() => {}) };
      const pending = checkAccount(cursor, d);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(await pending).toMatchObject({ state: "error", detail: "agent status did not answer in 15 s" });
    } finally {
      vi.useRealTimers();
    }
  });

  test("a failed start carries its message", async () => {
    const d = { which: () => "/bin/agent", exec: () => Promise.reject(new Error("spawn EACCES")) };
    expect(await checkAccount(cursor, d)).toMatchObject({ state: "error", detail: "spawn EACCES" });
  });

  test("AGENT_NOT_LOGGED_IN is the text the usage ask rejects with", () => {
    expect(AGENT_NOT_LOGGED_IN).toBe("agent is not logged in");
  });
});

test("an account of an unknown provider is not installed: nothing is started", async () => {
  const d = deps();
  const status = await checkAccount(account({ provider: "mystery" as never }), d.deps);
  expect(status).toMatchObject({ state: "not-installed", detail: 'Unknown provider "mystery"' });
  expect(d.execCalls).toEqual([]);
});

describe("an API gateway account", () => {
  const gw = account({ provider: "gateway", baseUrl: "https://llm.example.com", model: "deepseek-flash" });
  const KEY_INFO = { info: { budget_limits: [], budget_limits_usage: {} } };
  const withUsage = (answer: () => Promise<unknown>, extra: Partial<Parameters<typeof checkAccount>[1]> = {}) => ({ ...deps().deps, gatewayUsage: async () => answer(), ...extra });

  test("is connected when the gateway answers its key info; the detail is the model; claude auth status is never run", async () => {
    const d = deps();
    const asked: string[] = [];
    const status = await checkAccount(gw, { ...d.deps, gatewayUsage: async (a) => (asked.push(a.id), KEY_INFO) });
    expect(status).toMatchObject({ state: "connected", detail: "deepseek-flash" });
    expect(asked).toEqual(["p"]);
    expect(d.execCalls).toEqual([]);
  });

  test("claude not installed is not-installed (the account runs on claude), nothing is asked", async () => {
    let asked = false;
    const status = await checkAccount(gw, { ...deps().deps, which: () => null, gatewayUsage: async () => ((asked = true), KEY_INFO) });
    expect(status).toMatchObject({ state: "not-installed", detail: CLAUDE_NOT_FOUND });
    expect(asked).toBe(false);
  });

  test("no saved key is not-logged-in with the no-key text", async () => {
    expect(await checkAccount(gw, withUsage(() => Promise.reject(new Error(NO_KEY))))).toMatchObject({ state: "not-logged-in", detail: NO_KEY });
  });

  test("a refused key is an error that says so", async () => {
    expect(await checkAccount(gw, withUsage(() => Promise.reject(new Error(GATEWAY_REFUSED))))).toMatchObject({ state: "error", detail: GATEWAY_REFUSED });
  });

  test("any other failure carries the ask's own fixed message", async () => {
    expect(await checkAccount(gw, withUsage(() => Promise.reject(new Error("Could not get the gateway's usage"))))).toMatchObject({ state: "error", detail: "Could not get the gateway's usage" });
  });

  test("an answer that is not a LiteLLM key info is an error", async () => {
    for (const out of [{}, "x", null, { info: "no" }]) {
      expect(await checkAccount(gw, withUsage(async () => out))).toMatchObject({ state: "error", detail: "Could not get the gateway's usage" });
    }
  });

  test("without the ask wired it is an error, not a crash", async () => {
    expect(await checkAccount(gw, deps().deps)).toMatchObject({ state: "error" });
  });

  test("an answer that never comes is an error after the limit, and the ask is aborted", async () => {
    let signal: AbortSignal | undefined;
    const status = await checkAccount(gw, { ...deps().deps, gatewayUsage: (_a, s) => ((signal = s), new Promise(() => {})), limitMs: 20 });
    expect(status).toMatchObject({ state: "error", detail: "The gateway did not answer in 1 s (reading the key counts too)" });
    expect(signal?.aborted).toBe(true);
  });

  test("the limit is shown rounded up, and says the Keychain read is part of it", async () => {
    const hang = { ...deps().deps, gatewayUsage: () => new Promise<never>(() => {}) };
    expect((await checkAccount(gw, { ...hang, limitMs: 1500 })).detail).toBe("The gateway did not answer in 2 s (reading the key counts too)");
  });

  test("a Claude account never reaches the gateway ask", async () => {
    let asked = false;
    await checkAccount(account({}), { ...deps().deps, gatewayUsage: async () => ((asked = true), KEY_INFO) });
    expect(asked).toBe(false);
  });
});
