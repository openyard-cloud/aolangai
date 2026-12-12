import type { ClaudeOutcome } from "./claude-run.js";
import type { StreamReader } from "./claude-stream.js";
import { cut } from "./tool-text.js";

// agy prints `{"event":"<kind>","<kind>":{…}}`: the payload of a step_update or result line sits under a key named after
// the event; `init` has conversation_id at the top level (and an `init` object). Every field of agy's output is untrusted (undocumented, may change): a missing or wrongly typed one is ignored.
const LIMIT_WORDING = /quota|rate.?limit|resource.?exhausted|\b429\b|exhausted|usage limit/i;
const PARAMETER_KEYS = ["CommandLine", "Path", "AbsolutePath"];

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/** "<tool_name>(<first string parameter>)": CommandLine, then Path, then AbsolutePath, then any other string. */
function toolText(step: Json): string {
  const info = isObj(step.tool_info) ? step.tool_info : {};
  const name = str(step.tool_name) || str(info.name) || "tool";
  const params = isObj(info.parameters) ? info.parameters : {};
  const arg =
    PARAMETER_KEYS.map((k) => str(params[k])).find((v) => v) ?? Object.values(params).map(str).find((v) => v) ?? "";
  return `${name}(${cut(arg.replace(/\s+/g, " ").trim(), 80)})`;
}

export function createAgyStreamReader(onEvent?: (e: { kind: "tool" | "text"; text: string }) => void): StreamReader {
  let sessionId: string | undefined;
  let resultLine: Json | undefined;
  let contextTokens: number | undefined;
  let pending = "";

  const emit = (kind: "tool" | "text", text: string) => {
    try {
      onEvent?.({ kind, text });
    } catch {
      // A display callback must not break the run.
    }
  };

  function step(msg: Json): void {
    const state = str(msg.state);
    if (msg.step_type === "tool") {
      if (state === "ACTIVE") emit("tool", toolText(msg));
    } else if (msg.step_type === "agent_response") {
      const delta = str(msg.text_delta);
      if (delta) pending += delta;
      const u = isObj(msg.usage) ? msg.usage : undefined;
      const input = num(u?.input_tokens);
      const cached = num(u?.cache_read_tokens);
      if (input !== undefined || cached !== undefined) contextTokens = (input ?? 0) + (cached ?? 0);
      if (state === "DONE") {
        const text = pending.trim();
        if (text) emit("text", cut(text, 200));
      }
      // A step that ended (done or not, e.g. ERROR) does not leak its text into the next one.
      if (state !== undefined && state !== "ACTIVE") pending = "";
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
    const kind = str(msg.event);
    if (!kind) return;
    const payload = isObj(msg[kind]) ? msg[kind] : undefined;
    if (kind === "init") {
      const id = str(msg.conversation_id) || str(payload?.conversation_id);
      if (id) sessionId = id;
    } else if (kind === "step_update" && payload) step(payload);
    else if (kind === "result" && payload) {
      resultLine = payload;
      // A result names its conversation too; it is the one to resume.
      const id = str(payload.conversation_id);
      if (id && !sessionId) sessionId = id;
    }
  }

  function result(): ReturnType<StreamReader["result"]> {
    const r = resultLine;
    if (!r) return undefined;
    if (r.status === "SUCCESS") {
      const usage = isObj(r.usage) ? r.usage : undefined;
      const denials = (Array.isArray(r.denied_actions) ? r.denied_actions : [])
        .map((d) => (isObj(d) ? str(d.display_name) || str(d.action) : undefined))
        .filter((d): d is string => !!d);
      return {
        kind: "done",
        result: str(r.response) ?? "",
        sessionId: sessionId ?? "",
        denials,
        inputTokens: num(usage?.input_tokens),
        outputTokens: num(usage?.output_tokens),
        contextTokens,
      };
    }
    if (r.status !== "ERROR") return undefined;
    const error = str(r.error)?.trim();
    if (error && LIMIT_WORDING.test(error)) return { kind: "limited", message: error, sessionId };
    return { kind: "failed", error: error || "agy reported an error", sessionId };
  }

  return {
    feed,
    sessionId: () => sessionId,
    foreignKeySource: () => undefined,
    result,
    succeeded: () => resultLine?.status === "SUCCESS",
  };
}
