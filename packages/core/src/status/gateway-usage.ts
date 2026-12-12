import { GATEWAY_REFUSED, NO_KEY } from "../accounts/env.js";
import { keychainService, readKey } from "../accounts/keychain.js";
import type { UsageFetch } from "./usage-fetcher.js";

/** What the ask rejects with when the base URL is missing or not http(s). */
export const GATEWAY_URL_REQUIRED = "The gateway address must start with http:// or https://";
/** What the ask rejects with for every failure but a refused key and a missing key. Never carries the key or the gateway's own text. */
export const GATEWAY_USAGE_FAILED = "Could not get the gateway's usage";
/** How long the gateway has to answer. */
export const GATEWAY_LIMIT_MS = 15_000;
/** The most of an answer that is read: `/key/info` is a few KB. */
const BODY_CAP = 1_000_000;

export interface GatewayUsageFetcherOptions {
  /** The `security` executable the key is read with; tests give a fake. */
  securityPath?: string;
  /** How long the gateway has to answer. Default 15 s. */
  limitMs?: number;
}

/**
 * The one place that decides where an API gateway key may be sent: `baseUrl` trimmed, without trailing slashes or a final `/v1`, when it
 * is an http or https address, else it throws GATEWAY_URL_REQUIRED. The account form, the models list and the budget ask all use it.
 */
export function gatewayUrl(baseUrl: string | undefined): string {
  // A gateway shows its OpenAI-compatible address, ending in /v1; Claude Code and /key/info need the root.
  const base = (baseUrl ?? "").trim().replace(/\/+$/, "").replace(/\/v1$/i, "").replace(/\/+$/, "");
  try {
    const { protocol } = new URL(base);
    if (protocol === "http:" || protocol === "https:") return base;
  } catch {
    // refused below
  }
  throw new Error(GATEWAY_URL_REQUIRED);
}

/**
 * The text of a response, read in pieces so a body past `cap` characters is never held whole: refused up front by its
 * content-length, and cancelled as soon as what was read passes the cap. Throws "The gateway's answer is too big".
 */
export async function readBodyCapped(res: Response, cap: number): Promise<string> {
  const tooBig = () => {
    void res.body?.cancel().catch(() => undefined);
    return new Error("The gateway's answer is too big");
  };
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > cap) throw tooBig();
  if (!res.body) return "";
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
    if (text.length > cap) {
      void reader.cancel().catch(() => undefined);
      throw new Error("The gateway's answer is too big");
    }
  }
  return text + decoder.decode();
}

/**
 * Asks a LiteLLM gateway for its key's budgets (`GET <baseUrl>/key/info`, the key from the Keychain as a Bearer token)
 * and returns the parsed JSON. The key is read at ask time and goes nowhere but that one header. Rejects with a fixed
 * message, never the key or the gateway's own text: NO_KEY (nothing saved), GATEWAY_REFUSED (401 or 403),
 * GATEWAY_URL_REQUIRED, "The quota check was cancelled" (the caller's abort) or GATEWAY_USAGE_FAILED (anything else,
 * the time limit included).
 */
export function createGatewayUsageFetcher(o: GatewayUsageFetcherOptions = {}): UsageFetch {
  return async (account, signal) => {
    const cancelled = () => new Error("The quota check was cancelled");
    if (signal.aborted) throw cancelled();
    const url = `${gatewayUrl(account.baseUrl)}/key/info`;
    const key = await readKey(keychainService(account), { ...(o.securityPath ? { securityPath: o.securityPath } : {}) });
    if (key === undefined) throw new Error(NO_KEY);
    if (signal.aborted) throw cancelled();
    try {
      // A redirect is not followed: the key must not go anywhere but the address the owner typed.
      const res = await fetch(url, {
        headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
        redirect: "manual",
        signal: AbortSignal.any([signal, AbortSignal.timeout(o.limitMs ?? GATEWAY_LIMIT_MS)]),
      });
      if (res.status === 401 || res.status === 403) {
        void res.body?.cancel().catch(() => undefined);
        throw new Error(GATEWAY_REFUSED);
      }
      if (!res.ok) {
        void res.body?.cancel().catch(() => undefined);
        throw new Error(GATEWAY_USAGE_FAILED);
      }
      const text = await readBodyCapped(res, BODY_CAP);
      const json: unknown = JSON.parse(text);
      if (typeof json !== "object" || json === null || Array.isArray(json)) throw new Error(GATEWAY_USAGE_FAILED);
      return json;
    } catch (e) {
      if (signal.aborted) throw cancelled();
      throw new Error(e instanceof Error && e.message === GATEWAY_REFUSED ? GATEWAY_REFUSED : GATEWAY_USAGE_FAILED);
    }
  };
}
