import type { StreamReader } from "./claude-stream.js";
import { cut } from "./tool-text.js";

// `agent -p --output-format stream-json` prints one JSON object per line: system/init, user, thinking, assistant,
// tool_call (started, completed) and a final result. Every field of its output is untrusted (a CLI that is being
// renamed, undocumented): a missing or wrongly typed one is ignored, never thrown on.
const LIMIT_WORDING = /usage limit|out of (credits|usage)|credits|quota|rate.?limit|\b429\b|upgrade your plan/i;

/** The kind comes from a key of untrusted output: it is cut before it is shown or named in a denial. */
const KIND_MAX = 40;

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const oneLine = (s: string) => cut(s.replace(/\s+/g, " ").trim(), 80);

/** The `<kind>ToolCall` entry of a tool_call line: its kind (without the suffix) and its args. */
function toolCall(msg: Json): { kind: string; call: Json; args: Json } | undefined {
  const tc = msg.tool_call;
  if (!isObj(tc)) return undefined;
  for (const [key, call] of Object.entries(tc)) {
    if (!key.endsWith("ToolCall") || !isObj(call)) continue;
    return { kind: cut(key.slice(0, -"ToolCall".length), KIND_MAX), call, args: isObj(call.args) ? call.args : {} };
  }
  return undefined;
}

/** The argument a tool is named by: the path for edit, the command for shell, else the first string argument. */
function mainArg(kind: string, args: Json): string {
  const named = kind === "shell" ? str(args.command) : kind === "edit" ? str(args.path) : undefined;
  return named ?? Object.values(args).map(str).find((v) => v) ?? "";
}

export function createCursorStreamReader(onEvent?: (e: { kind: "tool" | "text"; text: string }) => void): StreamReader {
  let sessionId: string | undefined;
  let foreignKeySource: string | undefined;
  let resultLine: Json | undefined;
  const denials: string[] = [];

  const emit = (kind: "tool" | "text", text: string) => {
    try {
      onEvent?.({ kind, text });
    } catch {
      // A display callback must not break the run.
    }
  };

  function assistant(msg: Json): void {
    const message = isObj(msg.message) ? msg.message : {};
    const content = Array.isArray(message.content) ? message.content : [];
    for (const block of content) {
      if (!isObj(block) || block.type !== "text") continue;
      const text = str(block.text)?.trim();
      if (text) emit("text", cut(text, 200));
    }
  }

  function tool(msg: Json): void {
    const tc = toolCall(msg);
    if (!tc) return;
    if (msg.subtype === "started") {
      emit("tool", `${tc.kind}(${oneLine(mainArg(tc.kind, tc.args))})`);
    } else if (msg.subtype === "completed") {
      const res = isObj(tc.call.result) ? tc.call.result : undefined;
      const rejected = res && isObj(res.rejected) ? res.rejected : undefined;
      if (!rejected) return;
      // A command or edit the account's rules did not allow: shown as the Claude reader shows its denials, once each.
      const arg = tc.kind === "shell" ? str(rejected.command) || mainArg(tc.kind, tc.args) : mainArg(tc.kind, tc.args);
      const name = tc.kind ? tc.kind[0]!.toUpperCase() + tc.kind.slice(1) : "Tool";
      const text = `${name}(${oneLine(arg)})`;
      if (!denials.includes(text)) denials.push(text);
    }
  }

  function feed(line: string): void {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return;
    let msg: unknown;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (!isObj(msg)) return;
    if (msg.type === "system" && msg.subtype === "init") {
      const id = str(msg.session_id);
      if (id) sessionId = id;
      // Anything but the account's own login (an API key in the environment, say) bills somewhere else.
      if (msg.apiKeySource !== undefined && msg.apiKeySource !== "login") {
        foreignKeySource = cut(str(msg.apiKeySource) ?? JSON.stringify(msg.apiKeySource) ?? "unknown", 80);
      }
    } else if (msg.type === "assistant") assistant(msg);
    else if (msg.type === "tool_call") tool(msg);
    else if (msg.type === "result") resultLine = msg;
  }

  function result(): ReturnType<StreamReader["result"]> {
    const r = resultLine;
    if (!r) return undefined;
    const sid = str(r.session_id) || sessionId;
    const text = str(r.result) ?? "";

    if (r.is_error === false) {
      const u = isObj(r.usage) ? r.usage : undefined;
      const parts = [num(u?.inputTokens), num(u?.cacheReadTokens), num(u?.cacheWriteTokens)];
      return {
        kind: "done",
        result: text,
        sessionId: sid ?? "",
        denials: [...denials],
        // The input side, as Claude's reader counts it: fresh plus cached tokens.
        inputTokens: parts.some((p) => p !== undefined) ? parts.reduce<number>((a, p) => a + (p ?? 0), 0) : undefined,
        outputTokens: num(u?.outputTokens),
        contextTokens: undefined,
      };
    }

    // Only an explicit is_error: true can be a limit; a result without the flag is just malformed.
    if (r.is_error !== true) return { kind: "failed", error: "agent returned an invalid result", sessionId: sid };
    if (text && LIMIT_WORDING.test(text)) return { kind: "limited", message: text, sessionId: sid };
    return { kind: "failed", error: text.trim() || "agent reported an error", sessionId: sid };
  }

  return {
    feed,
    sessionId: () => sessionId,
    foreignKeySource: () => foreignKeySource,
    result,
    succeeded: () => resultLine?.is_error === false,
  };
}
