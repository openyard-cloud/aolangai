import { GATEWAY_REFUSED, gatewayUrl, readBodyCapped } from "@aolangai/core";

/** How long the gateway has to list its models. */
export const MODELS_LIMIT_MS = 15_000;
/** What the ask rejects with for every failure but a refused key and a bad address (GATEWAY_URL_REQUIRED). Never carries the key or the gateway's own text. */
export const MODELS_FAILED = "Could not get the gateway's models";
const BODY_CAP = 1_000_000;

/**
 * `GET <baseUrl>/v1/models` with the key as a Bearer token; the distinct ids of the models it lists. A redirect is
 * not followed (the key goes nowhere but the typed address). Rejects with a fixed message: never the key, never the gateway's own text.
 */
export async function fetchGatewayModels(baseUrl: string | undefined, key: string, o: { limitMs?: number } = {}): Promise<string[]> {
  const url = `${gatewayUrl(baseUrl)}/v1/models`; // throws GATEWAY_URL_REQUIRED: the key is never sent to a non-http(s) address
  try {
    const res = await fetch(url, { headers: { Authorization: `Bearer ${key}`, Accept: "application/json" }, redirect: "manual", signal: AbortSignal.timeout(o.limitMs ?? MODELS_LIMIT_MS) });
    if (res.status === 401 || res.status === 403) {
      void res.body?.cancel().catch(() => undefined);
      throw new Error(GATEWAY_REFUSED);
    }
    if (!res.ok) {
      void res.body?.cancel().catch(() => undefined);
      throw new Error(MODELS_FAILED);
    }
    const json: unknown = JSON.parse(await readBodyCapped(res, BODY_CAP));
    const data = typeof json === "object" && json !== null ? (json as { data?: unknown }).data : undefined;
    if (!Array.isArray(data)) throw new Error(MODELS_FAILED);
    const ids = data.flatMap((m: unknown) => {
      const id = typeof m === "object" && m !== null ? (m as { id?: unknown }).id : undefined;
      return typeof id === "string" && id !== "" ? [id] : [];
    });
    return [...new Set(ids)];
  } catch (e) {
    throw new Error(e instanceof Error && e.message === GATEWAY_REFUSED ? GATEWAY_REFUSED : MODELS_FAILED);
  }
}
