import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Account } from "../types.js";
import { installFakeClaude, type FakeClaude } from "../testing/fake-claude.js";
import { canAsk, createAgyUsageFetcher, createProviderFetch } from "./agy-usage.js";

const account: Account = { id: "g", name: "Gemini", accepting: true, allowedDirs: [], reservePct: 90, provider: "antigravity" };
const USAGE = fs.readFileSync(new URL("./fixtures/agy-usage.json", import.meta.url), "utf8").trim();
// What agy prints when it is not logged in (a real capture): the login URL on stderr, then, once stopped, an ERROR result.
const LOGGED_OUT_STDERR = fs.readFileSync(new URL("./fixtures/agy-usage-logged-out.stderr", import.meta.url), "utf8");
const LOGGED_OUT_JSON = fs.readFileSync(new URL("./fixtures/agy-usage-logged-out.json", import.meta.url), "utf8").trim();

let fake: FakeClaude;
let work: string;
let logFile: string;
let savedEnv: NodeJS.ProcessEnv;

beforeAll(() => { fake = installFakeClaude(); });
afterAll(() => fake.cleanup());
beforeEach(() => {
  savedEnv = { ...process.env };
  work = fs.mkdtempSync(path.join(os.tmpdir(), "agy-usage-"));
  logFile = path.join(work, "log.json");
  process.env.FAKE_AGY_LOG = logFile;
});
afterEach(() => {
  for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
  Object.assign(process.env, savedEnv);
  fs.rmSync(work, { recursive: true, force: true });
});

const script = (s: object) => void (process.env.FAKE_AGY_SCRIPT = JSON.stringify(s));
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

describe("createAgyUsageFetcher", () => {
  it("runs `agy --output-format json -p /usage` in cwd and parses what it printed", async () => {
    script({ lines: [USAGE] });
    const fetch = createAgyUsageFetcher({ agyPath: fake.agyPath, cwd: work });
    const res = (await fetch(account, new AbortController().signal)) as { command: { name: string } };
    expect(res.command.name).toBe("usage");
    const log = JSON.parse(fs.readFileSync(logFile, "utf8")) as { argv: string[]; cwd: string; env: Record<string, string> };
    expect(log.argv).toEqual(["--output-format", "json", "-p", "/usage"]);
    expect(fs.realpathSync(log.cwd)).toBe(fs.realpathSync(work));
    expect(log.env.CLAUDE_CONFIG_DIR).toBeUndefined();
    expect(log.env.AOLANGAI_RUN_ID).toBeUndefined();
  });

  it("creates the folder when it does not exist", async () => {
    script({ lines: [USAGE] });
    const cwd = path.join(work, "probe", "deeper");
    await createAgyUsageFetcher({ agyPath: fake.agyPath, cwd })(account, new AbortController().signal);
    expect(fs.existsSync(cwd)).toBe(true);
  });

  it("rejects on a non-zero exit, with stderr", async () => {
    script({ stderr: "not logged in", exitCode: 1 });
    await expect(createAgyUsageFetcher({ agyPath: fake.agyPath, cwd: work })(account, new AbortController().signal)).rejects.toThrow(/not logged in/);
  });

  it("agy asking for a login (stderr 'Authentication required') is stopped at once: its group is killed and the ask rejects as not logged in", async () => {
    script({ stderr: LOGGED_OUT_STDERR, delayMs: 60_000, lines: [LOGGED_OUT_JSON], exitCode: 1 });
    const started = Date.now();
    const caught = createAgyUsageFetcher({ agyPath: fake.agyPath, cwd: work })(account, new AbortController().signal).catch((e: Error) => e);
    const e = (await caught) as Error;
    expect(e.message).toBe("agy is not logged in");
    expect(Date.now() - started).toBeLessThan(5000);
    const { pid } = JSON.parse(fs.readFileSync(logFile, "utf8")) as { pid: number };
    expect(await until(() => !alive(pid), 3000)).toBe(true);
  });

  it("the login text is found in any case, and wherever it falls in a long stderr", async () => {
    script({ stderr: "x".repeat(2000) + "\nAUTHENTICATION REQUIRED. Please visit\n" + "y".repeat(2000), delayMs: 60_000 });
    const e = (await createAgyUsageFetcher({ agyPath: fake.agyPath, cwd: work })(account, new AbortController().signal).catch((x: Error) => x)) as Error;
    expect(e.message).toBe("agy is not logged in");
  });

  it("a non-zero exit whose JSON error talks about authentication rejects as not logged in", async () => {
    script({ lines: [LOGGED_OUT_JSON], exitCode: 1 });
    await expect(createAgyUsageFetcher({ agyPath: fake.agyPath, cwd: work })(account, new AbortController().signal)).rejects.toThrow("agy is not logged in");
  });

  it("a non-zero exit with another JSON error keeps the stderr / exit text", async () => {
    script({ lines: [JSON.stringify({ status: "ERROR", error: "boom" })], exitCode: 1 });
    await expect(createAgyUsageFetcher({ agyPath: fake.agyPath, cwd: work })(account, new AbortController().signal)).rejects.toThrow("agy exited with code 1");
  });

  it("an agy killed by a signal (not our abort) says so", async () => {
    script({ sleepMs: 60_000 });
    const p = createAgyUsageFetcher({ agyPath: fake.agyPath, cwd: work })(account, new AbortController().signal);
    const caught = p.catch((e: Error) => e);
    await until(() => fs.existsSync(logFile), 5000);
    process.kill((JSON.parse(fs.readFileSync(logFile, "utf8")) as { pid: number }).pid, "SIGKILL");
    expect(((await caught) as Error).message).toBe("agy was stopped by signal SIGKILL");
  });

  it("rejects on output that is not JSON", async () => {
    script({ lines: ["hello"] });
    await expect(createAgyUsageFetcher({ agyPath: fake.agyPath, cwd: work })(account, new AbortController().signal)).rejects.toThrow(/Could not read/);
  });

  it("rejects when agy cannot be started", async () => {
    await expect(createAgyUsageFetcher({ agyPath: path.join(work, "nope"), cwd: work })(account, new AbortController().signal)).rejects.toThrow();
  });

  it("an abort kills the process (group) and rejects", async () => {
    script({ sleepMs: 60_000 });
    const ac = new AbortController();
    const p = createAgyUsageFetcher({ agyPath: fake.agyPath, cwd: work })(account, ac.signal);
    const caught = p.catch((e: Error) => e);
    await until(() => fs.existsSync(logFile), 5000);
    const { pid } = JSON.parse(fs.readFileSync(logFile, "utf8")) as { pid: number };
    expect(alive(pid)).toBe(true);
    setTimeout(() => ac.abort(), 100);
    expect(((await caught) as Error).message).toBe("The quota check was cancelled");
    expect(await until(() => !alive(pid), 2000)).toBe(true);
  });

  it("a process that ignores SIGTERM is killed after a second", async () => {
    script({ sleepMs: 60_000, ignoreSigterm: true });
    const ac = new AbortController();
    const caught = createAgyUsageFetcher({ agyPath: fake.agyPath, cwd: work })(account, ac.signal).catch((e: Error) => e);
    await until(() => fs.existsSync(logFile), 5000);
    const { pid } = JSON.parse(fs.readFileSync(logFile, "utf8")) as { pid: number };
    ac.abort();
    expect(((await caught) as Error).message).toBe("The quota check was cancelled");
    expect(await until(() => !alive(pid), 3000)).toBe(true);
  });

  it("an already aborted signal starts nothing", async () => {
    script({ lines: [USAGE] });
    const ac = new AbortController();
    ac.abort();
    await expect(createAgyUsageFetcher({ agyPath: fake.agyPath, cwd: work })(account, ac.signal)).rejects.toThrow("The quota check was cancelled");
    expect(fs.existsSync(logFile)).toBe(false);
  });
});

describe("createProviderFetch", () => {
  const claude = async () => "claude";
  const agy = async () => "agy";
  const sig = new AbortController().signal;

  it("routes by the account's provider; no provider is claude", async () => {
    const f = createProviderFetch({ claude, agy });
    expect(await f({ ...account, provider: undefined }, sig)).toBe("claude");
    expect(await f({ ...account, provider: "claude" }, sig)).toBe("claude");
    expect(await f(account, sig)).toBe("agy");
  });

  it("a missing one rejects by name", async () => {
    await expect(createProviderFetch({ claude })(account, sig)).rejects.toThrow("agy not installed");
    await expect(createProviderFetch({ agy })({ ...account, provider: "claude" }, sig)).rejects.toThrow("claude not installed");
  });

  it("a Cursor account goes to agent; without it the ask rejects by name and the poller is told to skip it", async () => {
    const cursor = { ...account, provider: "cursor" as const };
    await expect(createProviderFetch({ claude, agy })(cursor, sig)).rejects.toThrow("agent not installed");
    expect(createProviderFetch({ claude, agy }).has("cursor")).toBe(false);
    await expect(createProviderFetch({ agent: async () => "agent" })(cursor, sig)).resolves.toBe("agent");
    expect(createProviderFetch({ agent: async () => "agent" }).has("cursor")).toBe(true);
  });

  it("an API gateway account never goes to claude's ask: its own ask, or none (and the poller skips it)", async () => {
    const gw = { ...account, provider: "gateway" as const };
    await expect(createProviderFetch({ claude, agy })(gw, sig)).rejects.toThrow("No quota ask for API gateway accounts");
    expect(createProviderFetch({ claude, agy }).has("gateway")).toBe(false);
    await expect(createProviderFetch({ claude, gateway: async () => "gateway" })(gw, sig)).resolves.toBe("gateway");
    expect(createProviderFetch({ gateway: async () => "gateway" }).has("gateway")).toBe(true);
    await expect(createProviderFetch({ claude, gateway: async () => "gateway" })({ ...gw, provider: "claude" }, sig)).resolves.toBe("claude");
  });
});

describe("canAsk", () => {
  const cursor = { provider: "cursor" as const };
  it("is false only for a provider the fetch says it has no ask for; a plain fetch asks them all", () => {
    const ask = async () => ({});
    expect(canAsk(createProviderFetch({ claude: ask, agy: ask }), cursor)).toBe(false);
    expect(canAsk(createProviderFetch({ claude: ask, agy: ask }), {})).toBe(true);
    expect(canAsk(createProviderFetch({ agent: ask }), cursor)).toBe(true);
    expect(canAsk(ask, cursor)).toBe(true);
  });
});
