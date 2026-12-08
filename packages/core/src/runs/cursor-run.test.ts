import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Account } from "../types.js";
import { installFakeClaude, type FakeClaude } from "../testing/fake-claude.js";
import { cursorArgs, cursorEnv, runCursor, type CursorRunRequest } from "./cursor-run.js";
import { decideOutcome } from "./supervise.js";

const account: Account = { id: "c", name: "Cursor", accepting: true, allowedDirs: [], reservePct: 90, provider: "cursor" };

const init = (extra: object = {}) => ({ type: "system", subtype: "init", apiKeySource: "login", session_id: "s-1", model: "Auto", ...extra });
const success = (extra: object = {}) => ({
  type: "result", subtype: "success", is_error: false, result: "all done", session_id: "s-1",
  usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 }, ...extra,
});
const fixture = (name: string): string[] => fs.readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8").split("\n").filter(Boolean);

let fake: FakeClaude;
let work: string;
let logFile: string;
let savedEnv: NodeJS.ProcessEnv;

beforeAll(() => { fake = installFakeClaude(); });
afterAll(() => fake.cleanup());
beforeEach(() => {
  savedEnv = { ...process.env };
  work = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-run-"));
  logFile = path.join(work, "log.json");
  process.env.FAKE_AGENT_LOG = logFile;
});
afterEach(() => {
  for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
  Object.assign(process.env, savedEnv);
  fs.rmSync(work, { recursive: true, force: true });
});

function script(s: object): void {
  process.env.FAKE_AGENT_SCRIPT = JSON.stringify(s);
}
function req(over: Partial<CursorRunRequest> = {}): CursorRunRequest {
  return { agentPath: fake.agentPath, account, cwd: work, prompt: "do it", runId: 7, timeoutMs: 20_000, ...over };
}
function log(): { argv: string[]; env: Record<string, string>; stdin: string; cwd: string; pid: number } {
  return JSON.parse(fs.readFileSync(logFile, "utf8"));
}

describe("cursorArgs", () => {
  const base = ["-p", "--output-format", "stream-json", "--trust"];
  it("is the bare run", () => {
    expect(cursorArgs({ account })).toEqual(base);
  });
  it("adds the model, resume and plan mode, in that order", () => {
    expect(cursorArgs({ account: { ...account, model: "m" }, resume: "s1", readOnly: true })).toEqual([...base, "--model", "m", "--resume", "s1", "--mode", "plan"]);
  });
  it("never asks for force, yolo or MCP approval, whatever the account says", () => {
    const args = cursorArgs({ account: { ...account, permissionMode: "bypassPermissions", model: "m" }, resume: "s1" });
    expect(args).toEqual([...base, "--model", "m", "--resume", "s1"]);
    expect(args.join(" ")).not.toMatch(/force|yolo|approve-mcps/);
  });
});

describe("cursorEnv", () => {
  it("drops the Claude and Cursor key variables, keeps the rest, and adds the run marker", () => {
    const env = cursorEnv(
      {
        PATH: "/bin", HOME: "/h", CLAUDE_CONFIG_DIR: "/c", ANTHROPIC_API_KEY: "k", CURSOR_API_KEY: "k", GROK_BUILD_API_KEY: "k",
        CURSOR_API_ENDPOINT: "https://e", CURSOR_OTHER: "keep", AOLANGAI_RUN_ID: "1",
      },
      { ...account, configDir: "/other" },
      9,
    );
    expect(env).toEqual({ PATH: "/bin", HOME: "/h", CURSOR_OTHER: "keep", AOLANGAI_RUN_ID: "9" });
  });
});

describe("runCursor", () => {
  it("passes the prompt as plain stdin and the agent argv, and returns done", async () => {
    script({ lines: [init(), success()] });
    const out = await runCursor(req({ prompt: 'say "hi"\nnow' }));
    expect(out).toEqual({ kind: "done", result: "all done", sessionId: "s-1", denials: [], inputTokens: 10, outputTokens: 2, contextTokens: undefined });
    const l = log();
    expect(l.argv).toEqual(["-p", "--output-format", "stream-json", "--trust"]);
    expect(l.stdin).toBe('say "hi"\nnow');
    expect(fs.realpathSync(l.cwd)).toBe(fs.realpathSync(work));
  });

  it("passes model, resume and read-only", async () => {
    script({ lines: [init(), success()] });
    await runCursor(req({ account: { ...account, model: "m" }, resume: "s1", readOnly: true }));
    expect(log().argv.slice(4)).toEqual(["--model", "m", "--resume", "s1", "--mode", "plan"]);
  });

  it("runs with the run marker and without the Claude or Cursor key variables", async () => {
    for (const k of ["CLAUDE_CONFIG_DIR", "ANTHROPIC_API_KEY", "CURSOR_API_KEY", "GROK_BUILD_API_KEY", "CURSOR_API_ENDPOINT"]) process.env[k] = "v";
    process.env.AOLANGAI_RUN_ID = "1";
    script({ lines: [init(), success()] });
    await runCursor(req());
    const env = log().env;
    expect(env.AOLANGAI_RUN_ID).toBe("7");
    for (const k of ["CLAUDE_CONFIG_DIR", "ANTHROPIC_API_KEY", "CURSOR_API_KEY", "GROK_BUILD_API_KEY", "CURSOR_API_ENDPOINT"]) expect(env[k]).toBeUndefined();
    expect(env.PATH).toBeTruthy();
  });

  it("a real run (edit, allowed ls): progress events, the pid and done", async () => {
    script({ lines: fixture("cursor-edit-and-ls.jsonl") });
    const events: unknown[] = [];
    const pids: number[] = [];
    const out = await runCursor(req({ onEvent: (e) => events.push(e), onSpawn: (p) => pids.push(p) }));
    expect(out).toMatchObject({ kind: "done", sessionId: "sess-edit", denials: [], outputTokens: 208 });
    expect(events).toContainEqual({ kind: "tool", text: "edit(/Users/x/proj/hello.txt)" });
    expect(events).toContainEqual({ kind: "tool", text: "shell(ls)" });
    expect(pids).toEqual([log().pid]);
  });

  it("a real run with a rejected shell call is done with the denial", async () => {
    script({ lines: fixture("cursor-rejected-shell.jsonl") });
    expect(await runCursor(req())).toMatchObject({ kind: "done", denials: ["Shell(whoami)"] });
  });

  it("returns limited for an error result that reads like running out", async () => {
    script({ lines: [init(), success({ subtype: "error", is_error: true, result: "You are out of credits" })], exitCode: 1 });
    expect(await runCursor(req())).toEqual({ kind: "limited", message: "You are out of credits", sessionId: "s-1" });
  });

  it("a run on another login (apiKeySource api_key) fails as a foreign login and is stopped", async () => {
    script({ early: [init({ apiKeySource: "api_key" })], delayMs: 30_000 });
    const out = await runCursor(req({ killGraceMs: 200 }));
    expect(out).toMatchObject({ kind: "failed", sessionId: "s-1" });
    expect((out as { error: string }).error).toMatch(/not running with this account's login \(apiKeySource: api_key\)/);
  });

  it("a foreign login says what Cursor's agent needs (no key in its environment, or agent login), not Claude's apiKeyHelper advice", async () => {
    script({ lines: [init({ apiKeySource: "api_key" }), success()] });
    const out = (await runCursor(req())) as { error: string };
    expect(out.error).toBe(
      "The worker is not running with this account's login (apiKeySource: api_key). Remove CURSOR_API_KEY or GROK_BUILD_API_KEY from the environment the worker starts in, or log in with agent login.",
    );
    expect(out.error).not.toContain("settings.json");
  });

  it("a foreign login hides a result that came with it", async () => {
    script({ lines: [init({ apiKeySource: "api_key" }), success()] });
    expect(await runCursor(req())).toMatchObject({ kind: "failed" });
  });

  it("returns stopped when aborted mid-run: SIGTERM ends the real stream with no result line", async () => {
    const partial = fixture("cursor-sigterm-partial.jsonl");
    script({ early: partial, delayMs: 30_000 });
    const ac = new AbortController();
    const out = await runCursor(req({ signal: ac.signal, onSpawn: () => setTimeout(() => ac.abort(), 700) }));
    expect(out).toEqual({ kind: "stopped", sessionId: "sess-partial" });
  });

  it("kills a hung agent that ignores SIGTERM after the grace time", async () => {
    script({ sleepMs: 30_000, ignoreSigterm: true });
    const ac = new AbortController();
    const out = await runCursor(req({ signal: ac.signal, killGraceMs: 200, onSpawn: () => setTimeout(() => ac.abort(), 400) }));
    expect(out).toEqual({ kind: "stopped", sessionId: undefined });
    const pid = log().pid;
    let alive = true;
    for (let i = 0; i < 200 && alive; i++) {
      try { process.kill(pid, 0); await new Promise((r) => setTimeout(r, 25)); } catch { alive = false; }
    }
    expect(alive).toBe(false);
  });

  it("does not start agent when already aborted", async () => {
    const ac = new AbortController();
    ac.abort();
    expect(await runCursor(req({ signal: ac.signal }))).toEqual({ kind: "stopped" });
    expect(fs.existsSync(logFile)).toBe(false);
  });

  it("fails with stderr when there is no result", async () => {
    script({ stderr: "nope", exitCode: 3 });
    expect(await runCursor(req())).toEqual({ kind: "failed", error: "nope", sessionId: undefined });
  });

  it("names the exit code when there is no result and no stderr", async () => {
    script({ exitCode: 3 });
    expect(await runCursor(req())).toEqual({ kind: "failed", error: "agent exited with code 3 without returning a result", sessionId: undefined });
  });

  it("fails when the executable is missing", async () => {
    const out = await runCursor(req({ agentPath: path.join(work, "no-such-agent") }));
    expect(out).toMatchObject({ kind: "failed" });
    expect((out as { error: string }).error).toMatch(/^Could not run the agent command: /);
  });

  it("times out", async () => {
    script({ lines: [init()], delayMs: 30_000 });
    const out = await runCursor(req({ timeoutMs: 400 }));
    expect(out).toMatchObject({ kind: "failed", error: "Timed out after 1 minute" });
  });
});

describe("decideOutcome label agent", () => {
  const base = { stderrTail: "", timeoutMs: 1000 };
  it("names agent in its texts", () => {
    expect(decideOutcome({ ...base, label: "agent", spawnError: "ENOENT" })).toEqual({ kind: "failed", error: "Could not run the agent command: ENOENT" });
    expect(decideOutcome({ ...base, label: "agent", exit: { code: 1, signal: null } })).toMatchObject({ error: "agent exited with code 1 without returning a result" });
  });
});
