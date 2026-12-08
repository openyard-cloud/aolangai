import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Account } from "../types.js";
import { installFakeClaude, type FakeClaude } from "../testing/fake-claude.js";
import { execFile, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { checkAccount } from "./connection.js";
import { createCursorUsageFetcher, type CursorUsageTiming } from "./cursor-usage.js";
import { quotaFromCursorUsage } from "./quota.js";

const account: Account = { id: "u", name: "Cursor", accepting: true, allowedDirs: [], reservePct: 90, provider: "cursor" };
// What agent drew at start and for /usage (a real capture under `script`; the folder replaced).
const START = fs.readFileSync(new URL("./fixtures/cursor-usage-start.raw", import.meta.url), "utf8");
const PANEL = fs.readFileSync(new URL("./fixtures/cursor-usage-panel.raw", import.meta.url), "utf8");
/** Short waits so a test takes well under a second per step. */
const FAST: Partial<CursorUsageTiming> = { quietMs: 150, typeByMs: 2000, keyGapMs: 100, doneQuietMs: 100, exitGapMs: 50, limitMs: 8000 };

let fake: FakeClaude;
let work: string;
let logFile: string;
let savedEnv: NodeJS.ProcessEnv;

beforeAll(() => { fake = installFakeClaude(); });
afterAll(() => fake.cleanup());
beforeEach(() => {
  savedEnv = { ...process.env };
  work = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-usage-"));
  logFile = path.join(work, "log.json");
  process.env.FAKE_AGENT_LOG = logFile;
});
afterEach(async () => {
  for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
  Object.assign(process.env, savedEnv);
  // The fake is closed after the ask settled and logs every key: let it go before its folder does.
  // A fake that outlives this is a failure: every exit path must end agent.
  if (fs.existsSync(logFile)) expect(await until(() => !alive(readLog().pid), 5000)).toBe(true);
  fs.rmSync(work, { recursive: true, force: true });
});

const screen = (s: object) => void (process.env.FAKE_AGENT_SCRIPT = JSON.stringify({ screen: s }));
type Log = { argv: string[]; cwd: string; env: Record<string, string>; pid: number; tty: boolean; typed: string };
const readLog = (): Log => JSON.parse(fs.readFileSync(logFile, "utf8")) as Log;
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const until = async (cond: () => boolean, ms: number) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
  return cond();
};
const fetcher = (timing: Partial<CursorUsageTiming> = FAST) => createCursorUsageFetcher({ agentPath: fake.agentPath, cwd: path.join(work, "cursor-probe"), timing });

describe("createCursorUsageFetcher", () => {
  it("starts agent --trust on a terminal under script in the probe folder, types /usage and Enter, and answers with the panel text", async () => {
    screen({ start: START, panel: PANEL, panelDelayMs: 200 });
    const text = (await fetcher()(account, new AbortController().signal)) as string;
    expect(typeof text).toBe("string");
    expect(text).not.toContain("\x1b");
    expect(quotaFromCursorUsage(text)!.models!.map((m) => [m.name, m.usedPct])).toEqual([["Included", 1], ["Auto", 1], ["API", 0]]);
    const log = readLog();
    expect(log.argv).toEqual(["--trust"]);
    expect(log.tty).toBe(true);
    expect(fs.realpathSync(log.cwd)).toBe(fs.realpathSync(path.join(work, "cursor-probe")));
    expect(log.typed.startsWith("/usage\r")).toBe(true);
    // then Esc and Ctrl-C twice: agent exits by itself
    expect(await until(() => readLog().typed === "/usage\r\x1b\x03\x03", 3000)).toBe(true);
    expect(await until(() => !alive(log.pid), 3000)).toBe(true);
  });

  it("agent gets no Claude config dir, no Cursor key and no run id", async () => {
    Object.assign(process.env, { CURSOR_API_KEY: "k", GROK_BUILD_API_KEY: "g", CURSOR_API_ENDPOINT: "e", AOLANGAI_RUN_ID: "4", CLAUDE_CONFIG_DIR: "/c" });
    screen({ start: START, panel: PANEL });
    await fetcher()({ ...account, configDir: "/cfg" }, new AbortController().signal);
    const { env } = readLog();
    for (const k of ["CURSOR_API_KEY", "GROK_BUILD_API_KEY", "CURSOR_API_ENDPOINT", "AOLANGAI_RUN_ID", "CLAUDE_CONFIG_DIR"]) expect(env[k]).toBeUndefined();
  });

  it("types /usage after typeByMs even when the screen has not gone quiet", async () => {
    screen({ start: START, panel: PANEL });
    const started = Date.now();
    await fetcher({ ...FAST, quietMs: 60_000, typeByMs: 1500 })(account, new AbortController().signal);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("the login screen stops it at once: no key is typed (a key would open the browser), the ask rejects as not logged in", async () => {
    screen({ start: "\r\n  Cursor Agent\r\n  \x1b[2mv2026.12.04-3564be9\x1b[22m\r\n  Press any key to log in...\r\n", panel: PANEL });
    const e = (await fetcher()(account, new AbortController().signal).catch((x: Error) => x)) as Error;
    expect(e.message).toBe("agent is not logged in");
    const log = readLog();
    expect(log.typed).toBe("");
    expect(await until(() => !alive(log.pid), 3000)).toBe(true);
  });

  it("a start screen that merely mentions 'not logged in' (a tip) is no login prompt: the panel is read", async () => {
    screen({ start: START.replace("Tip: Cursor CLI is now Grok Build!", "Tip: if you are not logged in, run agent login."), panel: PANEL });
    const text = (await fetcher()(account, new AbortController().signal)) as string;
    expect(quotaFromCursorUsage(text)!.models![0]).toMatchObject({ name: "Included", usedPct: 1 });
  });

  it("no panel before the limit: rejects with 'Could not read Cursor usage' and the agent is gone, even one that ignores Ctrl-C and hang-ups", async () => {
    screen({ start: START, stuck: true });
    const started = Date.now();
    const e = (await fetcher({ ...FAST, limitMs: 3000 })(account, new AbortController().signal).catch((x: Error) => x)) as Error;
    expect(e.message).toBe("Could not read Cursor usage");
    expect(Date.now() - started).toBeLessThan(6000);
    const { pid } = readLog();
    expect(await until(() => !alive(pid), 4000)).toBe(true);
  });

  it("a panel with `% used` but no On-Demand line is read at the limit, with the on-demand setting unknown", async () => {
    screen({ start: START, panel: "\r\n Usage • Pro\r\n Included        2% used\r\n" });
    const text = (await fetcher({ ...FAST, limitMs: 1500 })(account, new AbortController().signal)) as string;
    expect(quotaFromCursorUsage(text)).toMatchObject({ models: [{ name: "Included", usedPct: 2 }] });
    expect(quotaFromCursorUsage(text)!.onDemand).toBeUndefined();
    const { pid } = readLog();
    expect(await until(() => !alive(pid), 4000)).toBe(true);
  });

  it("a panel in other words: rejects with 'Could not read Cursor usage'", async () => {
    screen({ start: START, panel: "\r\n Usage • Pro\r\n Included: one percent, 4% used of something\r\n On-Demand: maybe\r\n" });
    await expect(fetcher()(account, new AbortController().signal)).rejects.toThrow(/^Could not read Cursor usage$/);
    const { pid } = readLog();
    expect(await until(() => !alive(pid), 4000)).toBe(true);
  });

  it("agent ending before the panel (here: it cannot be started): rejects with 'Could not read Cursor usage'", async () => {
    const fetch = createCursorUsageFetcher({ agentPath: path.join(work, "no-such-agent"), cwd: path.join(work, "cursor-probe"), timing: FAST });
    await expect(fetch(account, new AbortController().signal)).rejects.toThrow(/^Could not read Cursor usage$/);
  });

  it("abort: rejects as cancelled at once and the agent is gone", async () => {
    screen({ start: START, stuck: true });
    const ac = new AbortController();
    const pending = fetcher()(account, ac.signal).catch((x: Error) => x);
    expect(await until(() => fs.existsSync(logFile), 5000)).toBe(true);
    ac.abort();
    expect(((await pending) as Error).message).toBe("The quota check was cancelled");
    const { pid } = readLog();
    expect(await until(() => !alive(pid), 4000)).toBe(true);
  });

  it.each([
    ["a read", { start: START, panel: PANEL }, "read"],
    ["a refusal (stuck agent at the limit)", { start: START, stuck: true }, "rejected: Could not read Cursor usage"],
  ] as const)("a host that exits as soon as %s settles leaves no agent and no script behind", (_n, scr, outcome) => {
    screen(scr);
    const tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
    const child = path.join(path.dirname(fileURLToPath(import.meta.url)), "../testing/cursor-usage-child.ts");
    const r = spawnSync(process.execPath, ["--import", tsx, "--no-warnings", child, fake.agentPath, path.join(work, "cursor-probe")], { encoding: "utf8", timeout: 20_000 });
    expect(r.stdout.trim()).toBe(outcome);
    const { pid } = readLog();
    const scripts = spawnSync("pgrep", ["-f", `script -q /dev/null /bin/sh -c .*${fake.agentPath}`], { encoding: "utf8" }).stdout.trim();
    return until(() => !alive(pid), 3000).then((gone) => {
      expect(gone).toBe(true);
      expect(scripts).toBe("");
    });
  }, 30_000);

  it("an aborted signal never starts anything", async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(fetcher()(account, ac.signal)).rejects.toThrow("The quota check was cancelled");
    expect(fs.existsSync(logFile)).toBe(false);
  });
});

describe("Check through the fake agent", () => {
  const exec = (cmd: string, args: string[], env: Record<string, string>) =>
    new Promise<{ code: number; stdout: string }>((resolve) => execFile(cmd, args, { env }, (err, stdout) => resolve({ code: err ? 1 : 0, stdout: String(stdout) })));
  const which = (c: string) => (c === "agent" ? fake.agentPath : null);

  it("`agent status --format json` logged in: connected; logged out: not-logged-in", async () => {
    process.env.FAKE_AGENT_SCRIPT = JSON.stringify({ status: { status: "authenticated", isAuthenticated: true, userInfo: { email: "someone@example.com" } } });
    expect(await checkAccount(account, { exec, which })).toMatchObject({ state: "connected", detail: "Cursor" });
    expect((JSON.parse(fs.readFileSync(logFile, "utf8")) as { argv: string[] }).argv).toEqual(["status", "--format", "json"]);
    process.env.FAKE_AGENT_SCRIPT = JSON.stringify({ status: { status: "unauthenticated", isAuthenticated: false, message: "Not logged in" } });
    expect(await checkAccount(account, { exec, which })).toMatchObject({ state: "not-logged-in" });
  });
});
