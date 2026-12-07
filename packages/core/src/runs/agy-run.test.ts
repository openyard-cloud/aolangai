import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Account } from "../types.js";
import { installFakeClaude, type FakeClaude } from "../testing/fake-claude.js";
import { agyArgs, runAgy, type AgyRunRequest } from "./agy-run.js";
import { decideOutcome } from "./supervise.js";

const account: Account = { id: "g", name: "Gemini", accepting: true, allowedDirs: [], reservePct: 90, provider: "antigravity" };

const init = (id = "conv-1") => ({ event: "init", conversation_id: id, init: {} });
const resultLine = (r: object) => ({ event: "result", result: { conversation_id: "conv-1", ...r } });
const success = (extra: object = {}) => resultLine({ status: "SUCCESS", response: "all done", usage: { input_tokens: 10, output_tokens: 2 }, ...extra });

let fake: FakeClaude;
let work: string;
let logFile: string;
let savedEnv: NodeJS.ProcessEnv;

beforeAll(() => { fake = installFakeClaude(); });
afterAll(() => fake.cleanup());
beforeEach(() => {
  savedEnv = { ...process.env };
  work = fs.mkdtempSync(path.join(os.tmpdir(), "agy-run-"));
  logFile = path.join(work, "log.json");
  process.env.FAKE_AGY_LOG = logFile;
});
afterEach(() => {
  for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
  Object.assign(process.env, savedEnv);
  fs.rmSync(work, { recursive: true, force: true });
});

function script(s: object): void {
  process.env.FAKE_AGY_SCRIPT = JSON.stringify(s);
}
function req(over: Partial<AgyRunRequest> = {}): AgyRunRequest {
  return { agyPath: fake.agyPath, account, cwd: work, prompt: "do it", runId: 7, timeoutMs: 20_000, ...over };
}
function log(): { argv: string[]; env: Record<string, string>; stdin: string; cwd: string; pid: number } {
  return JSON.parse(fs.readFileSync(logFile, "utf8"));
}

describe("agyArgs", () => {
  const base = ["--input-format", "stream-json", "--output-format", "stream-json", "-p", ""];
  it("defaults to accept-edits", () => {
    expect(agyArgs({ account })).toEqual([...base, "--mode", "accept-edits"]);
  });
  it("uses the account's mode, model and the resume conversation", () => {
    expect(agyArgs({ account: { ...account, permissionMode: "auto", model: "m" }, resume: "c1" })).toEqual([...base, "--mode", "auto", "--model", "m", "--conversation", "c1"]);
  });
  it("read-only means plan, whatever the account's mode", () => {
    expect(agyArgs({ account: { ...account, permissionMode: "auto", model: "m" }, resume: "c1", readOnly: true })).toEqual([...base, "--mode", "plan", "--model", "m", "--conversation", "c1"]);
  });
});

describe("runAgy", () => {
  it("passes the prompt as one NDJSON line on stdin and the agy argv, and returns done", async () => {
    script({ lines: [init(), success()] });
    const out = await runAgy(req({ prompt: 'say "hi"\nnow' }));
    expect(out).toEqual({ kind: "done", result: "all done", sessionId: "conv-1", denials: [], inputTokens: 10, outputTokens: 2, contextTokens: undefined });
    const l = log();
    expect(l.argv).toEqual(["--input-format", "stream-json", "--output-format", "stream-json", "-p", "", "--mode", "accept-edits"]);
    expect(l.stdin).toBe(JSON.stringify({ event: "user", message: { content: 'say "hi"\nnow' } }) + "\n");
    expect(fs.realpathSync(l.cwd)).toBe(fs.realpathSync(work));
  });

  it("passes model, resume and read-only", async () => {
    script({ lines: [init(), success()] });
    await runAgy(req({ account: { ...account, model: "m" }, resume: "c1", readOnly: true }));
    expect(log().argv.slice(6)).toEqual(["--mode", "plan", "--model", "m", "--conversation", "c1"]);
  });

  it("runs with the run marker and without CLAUDE_CONFIG_DIR or CLAUDE_/ANTHROPIC_ variables", async () => {
    process.env.CLAUDE_CONFIG_DIR = "/somewhere";
    process.env.ANTHROPIC_API_KEY = "k";
    process.env.AOLANGAI_RUN_ID = "1";
    script({ lines: [init(), success()] });
    await runAgy(req({ account: { ...account, configDir: "/other" } }));
    const env = log().env;
    expect(env.AOLANGAI_RUN_ID).toBe("7");
    expect(env.CLAUDE_CONFIG_DIR).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
  });

  it("reports progress events and the pid", async () => {
    script({ lines: [init(), { event: "step_update", step_update: { step_type: "tool", tool_name: "run_command", state: "ACTIVE", tool_info: { name: "run_command", parameters: { CommandLine: "ls" } } } }, success()] });
    const events: unknown[] = [];
    const pids: number[] = [];
    await runAgy(req({ onEvent: (e) => events.push(e), onSpawn: (p) => pids.push(p) }));
    expect(events).toEqual([{ kind: "tool", text: "run_command(ls)" }]);
    expect(pids).toEqual([log().pid]);
  });

  it("returns limited for a quota error", async () => {
    script({ lines: [init(), resultLine({ status: "ERROR", error: "RESOURCE_EXHAUSTED: weekly quota" })], exitCode: 1 });
    expect(await runAgy(req())).toEqual({ kind: "limited", message: "RESOURCE_EXHAUSTED: weekly quota", sessionId: "conv-1" });
  });

  it("returns stopped when aborted mid-run (agy prints interrupted and exits 1)", async () => {
    script({ early: [init("conv-1")], delayMs: 30_000 });
    const ac = new AbortController();
    const out = await runAgy(req({ signal: ac.signal, onSpawn: () => setTimeout(() => ac.abort(), 500) }));
    // The init line was read before the stop, and the fake's "interrupted" result (nested shape) became `stopped`.
    expect(out).toEqual({ kind: "stopped", sessionId: "conv-1" });
  });

  it("kills a hung agy that ignores SIGTERM after the grace time", async () => {
    script({ sleepMs: 30_000, ignoreSigterm: true });
    const ac = new AbortController();
    const out = await runAgy(req({ signal: ac.signal, killGraceMs: 200, onSpawn: () => setTimeout(() => ac.abort(), 400) }));
    expect(out).toEqual({ kind: "stopped", sessionId: undefined });
    const pid = log().pid;
    let alive = true;
    for (let i = 0; i < 200 && alive; i++) {
      try { process.kill(pid, 0); await new Promise((r) => setTimeout(r, 25)); } catch { alive = false; }
    }
    expect(alive).toBe(false);
  });

  it("does not start agy when already aborted", async () => {
    const ac = new AbortController();
    ac.abort();
    expect(await runAgy(req({ signal: ac.signal }))).toEqual({ kind: "stopped" });
    expect(fs.existsSync(logFile)).toBe(false);
  });

  it("fails with stderr when there is no result", async () => {
    script({ stderr: "nope", exitCode: 3 });
    expect(await runAgy(req())).toEqual({ kind: "failed", error: "nope", sessionId: undefined });
  });

  it("names the exit code when there is no result and no stderr", async () => {
    script({ exitCode: 3 });
    expect(await runAgy(req())).toEqual({ kind: "failed", error: "agy exited with code 3 without returning a result", sessionId: undefined });
  });

  it("fails when the executable is missing", async () => {
    const out = await runAgy(req({ agyPath: path.join(work, "no-such-agy") }));
    expect(out).toMatchObject({ kind: "failed" });
    expect((out as { error: string }).error).toMatch(/^Could not run the agy command: /);
  });

  it("times out", async () => {
    script({ lines: [init()], delayMs: 30_000 });
    const out = await runAgy(req({ timeoutMs: 400 }));
    expect(out).toMatchObject({ kind: "failed", error: "Timed out after 1 minute" });
  });
});

describe("decideOutcome labels", () => {
  const base = { stderrTail: "", timeoutMs: 1000 };
  it("names agy in its texts, and claude by default", () => {
    expect(decideOutcome({ ...base, label: "agy", spawnError: "ENOENT" })).toEqual({ kind: "failed", error: "Could not run the agy command: ENOENT" });
    expect(decideOutcome({ ...base, label: "agy", exit: { code: 1, signal: null } })).toMatchObject({ error: "agy exited with code 1 without returning a result" });
    expect(decideOutcome({ ...base, exit: { code: 1, signal: null } })).toMatchObject({ error: "claude exited with code 1 without returning a result" });
  });
});
