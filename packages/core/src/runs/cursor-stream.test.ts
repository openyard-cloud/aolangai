import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { createCursorStreamReader } from "./cursor-stream.js";

const init = (extra: object = {}) => ({ type: "system", subtype: "init", apiKeySource: "login", session_id: "s-1", model: "Auto", ...extra });
const assistant = (text: string) => ({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] }, session_id: "s-1" });
const started = (call: object) => ({ type: "tool_call", subtype: "started", call_id: "c", tool_call: call, session_id: "s-1" });
const completed = (call: object) => ({ type: "tool_call", subtype: "completed", call_id: "c", tool_call: call, session_id: "s-1" });
const resultLine = (r: object = {}) => ({
  type: "result", subtype: "success", is_error: false, result: "all done", session_id: "s-1",
  usage: { inputTokens: 100, outputTokens: 7, cacheReadTokens: 50, cacheWriteTokens: 5, reasoningTokens: 3 }, ...r,
});

const fixture = (name: string): string[] => fs.readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8").split("\n").filter(Boolean);

function read(lines: unknown[]) {
  const events: { kind: string; text: string }[] = [];
  const reader = createCursorStreamReader((e) => events.push(e));
  for (const l of lines) reader.feed(typeof l === "string" ? l : JSON.stringify(l));
  return { reader, events };
}

describe("createCursorStreamReader on real output", () => {
  it("an edit and an allowed ls: done with the result text, tool events and tokens", () => {
    const { reader, events } = read(fixture("cursor-edit-and-ls.jsonl"));
    expect(reader.sessionId()).toBe("sess-edit");
    expect(reader.foreignKeySource()).toBeUndefined();
    expect(events).toEqual([
      { kind: "text", text: "Creating `hello.txt`, then running `ls`." },
      { kind: "tool", text: "edit(/Users/x/proj/hello.txt)" },
      { kind: "tool", text: "shell(ls)" },
      { kind: "text", text: "Created `hello.txt`.\n\n`ls` output:\n```\nc1.err\nc1.jsonl\nhello.txt\n```" },
    ]);
    expect(reader.result()).toEqual({
      kind: "done",
      result: "Creating `hello.txt`, then running `ls`.Created `hello.txt`.\n\n`ls` output:\n```\nc1.err\nc1.jsonl\nhello.txt\n```",
      sessionId: "sess-edit",
      denials: [],
      inputTokens: 14_570 + 22_656,
      outputTokens: 208,
      contextTokens: undefined,
    });
    expect(reader.succeeded()).toBe(true);
  });

  it("a rejected shell call is a denial (once, though it was tried twice) and the run is still done", () => {
    const { reader, events } = read(fixture("cursor-rejected-shell.jsonl"));
    expect(events.filter((e) => e.kind === "tool").map((e) => e.text)).toEqual(["shell(whoami)", "shell(whoami)", "getMcpTools(cursor)"]);
    expect(reader.result()).toMatchObject({ kind: "done", sessionId: "sess-rejected", denials: ["Shell(whoami)"], outputTokens: 466 });
  });

  it("a stream cut by SIGTERM has a session but no result", () => {
    const { reader } = read(fixture("cursor-sigterm-partial.jsonl"));
    expect(reader.sessionId()).toBe("sess-partial");
    expect(reader.result()).toBeUndefined();
    expect(reader.succeeded()).toBe(false);
  });
});

describe("createCursorStreamReader", () => {
  it("names a tool by its kind: edit(path), shell(command), else the first string argument cut to 80", () => {
    const long = "x".repeat(200);
    const { events } = read([
      started({ editToolCall: { args: { path: "/a/b.ts", streamContent: "zzz" } } }),
      started({ shellToolCall: { args: { command: "git  status\n--short", workingDirectory: "" } } }),
      started({ readToolCall: { args: { limit: 5, path: "/a/c.ts" } } }),
      started({ grepToolCall: { args: { pattern: long } } }),
      started({ weirdToolCall: { args: {} } }),
      started({ shellToolCall: {} }),
    ]);
    expect(events.map((e) => e.text)).toEqual([
      "edit(/a/b.ts)",
      "shell(git status --short)",
      "read(/a/c.ts)",
      `grep(${"x".repeat(79)}…)`,
      "weird()",
      "shell()",
    ]);
  });

  it("an untrusted tool kind is cut to 40 characters, in the progress line and in a denial's name", () => {
    const kind = "k".repeat(200);
    const { events, reader } = read([
      started({ [`${kind}ToolCall`]: { args: { path: "/a" } } }),
      completed({ [`${kind}ToolCall`]: { args: { path: "/a" }, result: { rejected: { reason: "no" } } } }),
      resultLine(),
    ]);
    const cutKind = `${"k".repeat(39)}…`;
    expect(events.map((e) => e.text)).toEqual([`${cutKind}(/a)`]);
    expect(reader.result()).toMatchObject({ kind: "done", denials: [`K${"k".repeat(38)}…(/a)`] });
  });

  it("shows a tool once, when it starts, not when it completes", () => {
    const { events } = read([started({ editToolCall: { args: { path: "/a" } } }), completed({ editToolCall: { args: { path: "/a" }, result: { success: {} } } })]);
    expect(events).toHaveLength(1);
  });

  it("emits assistant text, trimmed and cut to 200, skipping blank text and non-text blocks", () => {
    const { events } = read([
      assistant("  hello  "),
      assistant("   "),
      { type: "assistant", message: { content: [{ type: "image" }, { type: "text", text: "y".repeat(300) }, 5, null] } },
    ]);
    expect(events).toEqual([
      { kind: "text", text: "hello" },
      { kind: "text", text: `${"y".repeat(199)}…` },
    ]);
  });

  it("a rejected call of another kind is a denial named after its kind", () => {
    const { reader } = read([
      completed({ editToolCall: { args: { path: "/a/b.ts" }, result: { rejected: { reason: "no" } } } }),
      completed({ shellToolCall: { args: { command: "rm -rf /" }, result: { rejected: { command: "rm -rf x", reason: "" } } } }),
      completed({ shellToolCall: { args: { command: "ls" }, result: { success: {} } } }),
      resultLine(),
    ]);
    expect(reader.result()).toMatchObject({ kind: "done", denials: ["Edit(/a/b.ts)", "Shell(rm -rf x)"] });
  });

  it("ignores junk: blank lines, non-JSON, arrays, unknown types, wrongly typed fields", () => {
    const { reader, events } = read([
      "", "   ", "not json", "{broken", "[1,2]", "null", "42",
      { type: 5 },
      { type: "tool_call", tool_call: "nope" },
      { type: "tool_call", tool_call: { editToolCall: "nope" } },
      { type: "tool_call", subtype: "completed", tool_call: { shellToolCall: { args: 3, result: 4 } } },
      { type: "assistant", message: "nope" },
      { type: "assistant", message: { content: "nope" } },
      { type: "system", subtype: "init", session_id: 7, apiKeySource: "login" },
      { type: "thinking", subtype: "delta", text: "hm" },
      { type: "user" },
    ]);
    expect(events).toEqual([]);
    expect(reader.sessionId()).toBeUndefined();
    expect(reader.foreignKeySource()).toBeUndefined();
    expect(reader.result()).toBeUndefined();
  });

  it("apiKeySource other than login is a foreign key source; login or a missing field is not", () => {
    expect(read([init({ apiKeySource: "api_key" })]).reader.foreignKeySource()).toBe("api_key");
    expect(read([init({ apiKeySource: "env" })]).reader.foreignKeySource()).toBe("env");
    expect(read([init({ apiKeySource: 3 })]).reader.foreignKeySource()).toBe("3");
    expect(read([init({ apiKeySource: "login" })]).reader.foreignKeySource()).toBeUndefined();
    expect(read([init({ apiKeySource: undefined })]).reader.foreignKeySource()).toBeUndefined();
    expect(read([init({ apiKeySource: "x".repeat(200) })]).reader.foreignKeySource()).toHaveLength(80);
  });

  it("prefers the result line's session id, falls back to init's, then to an empty string", () => {
    expect(read([init(), resultLine({ session_id: "s-2" })]).reader.result()).toMatchObject({ sessionId: "s-2" });
    expect(read([init(), resultLine({ session_id: 5 })]).reader.result()).toMatchObject({ sessionId: "s-1" });
    expect(read([resultLine({ session_id: undefined })]).reader.result()).toMatchObject({ kind: "done", sessionId: "" });
  });

  it("done tolerates missing or wrongly typed usage and result text", () => {
    expect(read([resultLine({ usage: "x", result: 5 })]).reader.result()).toMatchObject({
      kind: "done", result: "", inputTokens: undefined, outputTokens: undefined,
    });
    expect(read([resultLine({ usage: { inputTokens: "9", outputTokens: 4 } })]).reader.result()).toMatchObject({ inputTokens: undefined, outputTokens: 4 });
    expect(read([resultLine({ usage: { inputTokens: 9 } })]).reader.result()).toMatchObject({ inputTokens: 9, outputTokens: undefined });
  });

  it.each([
    "You've hit your usage limit",
    "You are out of credits",
    "out of usage for this period",
    "Not enough credits to continue",
    "Monthly quota exceeded",
    "Rate limit reached",
    "rate-limit",
    "HTTP 429 Too Many Requests",
    "Please upgrade your plan",
  ])("an error result that reads like running out is limited: %s", (text) => {
    expect(read([init(), resultLine({ subtype: "error", is_error: true, result: text })]).reader.result()).toEqual({
      kind: "limited", message: text, sessionId: "s-1",
    });
  });

  it("any other error result is failed, with its text", () => {
    const { reader } = read([init(), resultLine({ subtype: "error", is_error: true, result: "Something broke" })]);
    expect(reader.result()).toEqual({ kind: "failed", error: "Something broke", sessionId: "s-1" });
    expect(reader.succeeded()).toBe(false);
  });

  it("an error result without text still says what happened; limit words in a done result do not matter", () => {
    expect(read([resultLine({ is_error: true, result: undefined })]).reader.result()).toMatchObject({ kind: "failed", error: "agent reported an error" });
    expect(read([resultLine({ result: "the quota docs say 429" })]).reader.result()).toMatchObject({ kind: "done" });
    expect(read([resultLine({ result: "429 credits", is_error: undefined })]).reader.result()).toMatchObject({ kind: "failed", error: "agent returned an invalid result" });
  });

  it("a callback that throws does not break the run", () => {
    const reader = createCursorStreamReader(() => { throw new Error("boom"); });
    reader.feed(JSON.stringify(assistant("hi")));
    reader.feed(JSON.stringify(resultLine()));
    expect(reader.result()).toMatchObject({ kind: "done" });
  });
});
