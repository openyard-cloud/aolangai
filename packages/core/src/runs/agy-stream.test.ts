import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { createAgyStreamReader } from "./agy-stream.js";

const init = (id = "conv-1") => ({ event: "init", conversation_id: id, init: { cwd: "/p" } });
const stepUpdate = (step: object) => ({ event: "step_update", step_update: { conversation_id: "conv-1", step_index: 1, ...step } });
const tool = (tool_name: string, parameters: unknown, state = "ACTIVE") =>
  stepUpdate({ step_type: "tool", state, tool_name, tool_info: { name: tool_name, parameters } });
const response = (extra: object = {}) => stepUpdate({ step_type: "agent_response", ...extra });
const resultLine = (r: object) => ({ event: "result", result: { conversation_id: "conv-1", ...r } });
const success = (extra: object = {}) =>
  resultLine({ status: "SUCCESS", response: "hello there\n", usage: { input_tokens: 11_621, output_tokens: 27 }, ...extra });

const fixture = (name: string): string[] => fs.readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8").split("\n").filter(Boolean);

function read(lines: unknown[]) {
  const events: { kind: string; text: string }[] = [];
  const reader = createAgyStreamReader((e) => events.push(e));
  for (const l of lines) reader.feed(typeof l === "string" ? l : JSON.stringify(l));
  return { reader, events };
}

describe("createAgyStreamReader", () => {
  it("reads a normal run: session, tool steps, one text event, done with tokens", () => {
    const { reader, events } = read([
      init(),
      stepUpdate({ step_type: "user_input", state: "DONE" }),
      tool("write_file", { Path: "/x/hello.txt", Content: "hi" }),
      tool("write_file", { Path: "/x/hello.txt" }, "DONE"),
      tool("run_command", { CommandLine: "ls" }),
      response({ state: "ACTIVE", text_delta: "hello there" }),
      response({ state: "ACTIVE", text_delta: "\n" }),
      response({ state: "DONE", usage: { input_tokens: 1_000, cache_read_tokens: 500 } }),
      success(),
    ]);
    expect(reader.sessionId()).toBe("conv-1");
    expect(events).toEqual([
      { kind: "tool", text: "write_file(/x/hello.txt)" },
      { kind: "tool", text: "run_command(ls)" },
      { kind: "text", text: "hello there" },
    ]);
    expect(reader.result()).toEqual({
      kind: "done", result: "hello there\n", sessionId: "conv-1", denials: [],
      inputTokens: 11_621, outputTokens: 27, contextTokens: 1_500,
    });
    expect(reader.succeeded()).toBe(true);
    expect(reader.foreignKeySource()).toBeUndefined();
  });

  it("does not carry the text of a step that ended in ERROR into the next one", () => {
    const { events } = read([
      response({ step_index: 1, state: "ACTIVE", text_delta: "lost" }),
      response({ step_index: 1, state: "ERROR" }),
      response({ step_index: 2, state: "ACTIVE", text_delta: "kept" }),
      response({ step_index: 2, state: "DONE" }),
    ]);
    expect(events).toEqual([{ kind: "text", text: "kept" }]);
  });

  it("prefers CommandLine, then Path, then AbsolutePath, and cuts the argument to 80", () => {
    const { events } = read([
      tool("a", { Path: "/p", CommandLine: "make" }),
      tool("b", { AbsolutePath: "/abs", Other: "x" }),
      tool("c", { Other: "x" }),
      tool("d", { CommandLine: "x".repeat(200) }),
      tool("e", undefined),
    ]);
    expect(events.map((e) => e.text)).toEqual(["a(make)", "b(/abs)", "c(x)", `d(${"x".repeat(79)}…)`, "e()"]);
  });

  it("takes the tool name from tool_info when the step has none", () => {
    const { events } = read([stepUpdate({ step_type: "tool", state: "ACTIVE", tool_info: { name: "view_file", parameters: { AbsolutePath: "/a" } } })]);
    expect(events).toEqual([{ kind: "tool", text: "view_file(/a)" }]);
  });

  it("leaves tokens undefined when agy gave no usage", () => {
    const { reader } = read([init(), resultLine({ status: "SUCCESS", response: "ok" })]);
    expect(reader.result()).toEqual({ kind: "done", result: "ok", sessionId: "conv-1", denials: [], inputTokens: undefined, outputTokens: undefined, contextTokens: undefined });
  });

  it("reports denied actions by display name, else action", () => {
    const { reader } = read([
      init(),
      success({ denied_actions: [{ action: "command", display_name: "Bash" }, { action: "web" }, "junk", { display_name: 5 }] }),
    ]);
    expect(reader.result()).toMatchObject({ kind: "done", denials: ["Bash", "web"] });
  });

  it("reads a quota-like error as limited", () => {
    const { reader } = read([init(), resultLine({ status: "ERROR", error: "RESOURCE_EXHAUSTED: weekly quota" })]);
    expect(reader.result()).toEqual({ kind: "limited", message: "RESOURCE_EXHAUSTED: weekly quota", sessionId: "conv-1" });
    expect(reader.succeeded()).toBe(false);
  });

  it.each(["rate limit reached", "Error 429", "usage limit", "quota exceeded"])("treats %s as limited", (error) => {
    expect(read([resultLine({ status: "ERROR", error })]).reader.result()).toMatchObject({ kind: "limited", message: error });
  });

  it("reads any other error as failed, and a missing error text has a default", () => {
    expect(read([init(), resultLine({ status: "ERROR", error: "boom" })]).reader.result()).toEqual({ kind: "failed", error: "boom", sessionId: "conv-1" });
    expect(read([resultLine({ status: "ERROR" })]).reader.result()).toEqual({ kind: "failed", error: "agy reported an error", sessionId: "conv-1" });
  });

  it("reads interrupted as failed with that text", () => {
    expect(read([init(), resultLine({ status: "ERROR", error: "interrupted" })]).reader.result()).toEqual({ kind: "failed", error: "interrupted", sessionId: "conv-1" });
  });

  it("ignores junk lines, unknown events and wrongly typed fields", () => {
    const { reader, events } = read([
      "", "Warning: odd", "{broken", "[1,2]", "null", { event: "other" }, { nothing: true },
      { event: "init", conversation_id: 7 },
      { event: "init", conversation_id: 7, init: "x" },
      { event: 5, step_update: {} },
      { event: "step_update", step_update: "x" },
      { event: "step_update", step_type: "tool", state: "ACTIVE", tool_name: "flat_shape" },
      { event: "result", status: "SUCCESS", response: "flat shape" },
      { event: "result", result: "x" },
      stepUpdate({ step_type: "tool", state: "ACTIVE", tool_name: 5, tool_info: "x" }),
      stepUpdate({ step_type: "agent_response", state: "ACTIVE", text_delta: 3 }),
      stepUpdate({ step_type: "agent_response", state: "DONE", usage: "x" }),
      stepUpdate({ step_type: 4, state: {} }),
      resultLine({ conversation_id: 5, status: "SUCCESS", response: 9, usage: { input_tokens: "1", output_tokens: null }, denied_actions: "no" }),
    ]);
    expect(reader.sessionId()).toBeUndefined();
    expect(events).toEqual([{ kind: "tool", text: "tool()" }]);
    expect(reader.result()).toEqual({ kind: "done", result: "", sessionId: "", denials: [], inputTokens: undefined, outputTokens: undefined, contextTokens: undefined });
  });

  it("has no result before a result line, and an unknown status is not a result", () => {
    expect(read([init()]).reader.result()).toBeUndefined();
    expect(read([resultLine({ status: "WEIRD" })]).reader.result()).toBeUndefined();
  });

  it("does not let a throwing display callback break the run", () => {
    const reader = createAgyStreamReader(() => { throw new Error("ui"); });
    reader.feed(JSON.stringify(tool("run_command", { CommandLine: "ls" })));
    reader.feed(JSON.stringify(success()));
    expect(reader.result()).toMatchObject({ kind: "done" });
  });

  describe("real agy output (fixtures)", () => {
    it("a plain answer", () => {
      const { reader, events } = read(fixture("agy-answer.jsonl"));
      expect(events).toEqual([{ kind: "text", text: "hello there" }]);
      expect(reader.sessionId()).toBe("conv-answer");
      expect(reader.result()).toEqual({
        kind: "done", result: "hello there\n", sessionId: "conv-answer", denials: [],
        inputTokens: 11_621, outputTokens: 27, contextTokens: 11_621,
      });
    });

    it("a written file, then a denied command", () => {
      const { reader, events } = read(fixture("agy-denied.jsonl"));
      expect(events).toEqual([
        { kind: "tool", text: "write_file(/Users/x/proj/hello.txt)" },
        { kind: "tool", text: "run_command(ls)" },
      ]);
      expect(reader.result()).toEqual({
        kind: "done", result: "", sessionId: "conv-denied", denials: ["Bash"],
        inputTokens: 13_925, outputTokens: 256, contextTokens: 2_277 + 9_599,
      });
    });

    it("a run stopped with SIGTERM", () => {
      const { reader, events } = read(fixture("agy-interrupted.jsonl"));
      expect(events).toEqual([]);
      expect(reader.result()).toEqual({ kind: "failed", error: "interrupted", sessionId: "conv-interrupted" });
      expect(reader.succeeded()).toBe(false);
    });
  });
});
