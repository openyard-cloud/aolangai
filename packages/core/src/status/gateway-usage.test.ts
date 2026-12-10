import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { GATEWAY_REFUSED, NO_KEY } from "../accounts/env.js";
import { installFakeSecurity, type FakeSecurity } from "../testing/fake-security.js";
import type { Account } from "../types.js";
import { createGatewayUsageFetcher, gatewayUrl, GATEWAY_USAGE_FAILED, GATEWAY_URL_REQUIRED, readBodyCapped } from "./gateway-usage.js";

const KEY_INFO = fs.readFileSync(new URL("./fixtures/gateway-key-info.json", import.meta.url), "utf8");
const KEY = "sk-test-123";

let server: http.Server;
let base: string;
let seen: { url: string; auth: string | undefined }[];
let handler: (req: http.IncomingMessage, res: http.ServerResponse) => void;
let sec: FakeSecurity;
let savedStore: string | undefined;

beforeAll(async () => {
  sec = installFakeSecurity();
  server = http.createServer((req, res) => {
    seen.push({ url: req.url ?? "", auth: req.headers.authorization });
    handler(req, res);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  sec.cleanup();
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});
beforeEach(() => {
  seen = [];
  handler = (_req, res) => res.writeHead(200, { "content-type": "application/json" }).end(KEY_INFO);
  fs.writeFileSync(sec.store, JSON.stringify({ "aolangai.key.gw": KEY }));
  fs.writeFileSync(sec.log, "");
  savedStore = process.env.FAKE_SECURITY_STORE;
  Object.assign(process.env, sec.env);
});
afterEach(() => {
  if (savedStore === undefined) delete process.env.FAKE_SECURITY_STORE;
  else process.env.FAKE_SECURITY_STORE = savedStore;
});

const account = (over: Partial<Account> = {}): Account => ({ id: "gw", name: "API", accepting: false, allowedDirs: [], reservePct: 90, provider: "gateway", baseUrl: base, model: "deepseek-flash", ...over });
const fetcher = () => createGatewayUsageFetcher({ securityPath: sec.securityPath });
const ask = (a: Account = account(), signal: AbortSignal = new AbortController().signal) => fetcher()(a, signal);

describe("createGatewayUsageFetcher", () => {
  it("asks GET <base>/key/info with the key as a Bearer token and returns the parsed JSON", async () => {
    const res = (await ask()) as { info: { budget_limits: unknown[] } };
    expect(seen).toEqual([{ url: "/key/info", auth: `Bearer ${KEY}` }]);
    expect(res.info.budget_limits).toHaveLength(2);
  });

  it("reads the key from the account's Keychain item at ask time (and never puts it in security's argv)", async () => {
    await ask();
    expect(sec.calls().map((c) => c.argv)).toEqual([["find-generic-password", "-s", "aolangai.key.gw", "-a", "aolangai", "-w"]]);
    fs.writeFileSync(sec.store, JSON.stringify({ "aolangai.key.gw": "sk-test-456" }));
    await ask();
    expect(seen[1]!.auth).toBe("Bearer sk-test-456");
  });

  it("drops trailing slashes of the base URL", async () => {
    await ask(account({ baseUrl: `${base}///` }));
    expect(seen[0]!.url).toBe("/key/info");
  });

  it.each([undefined, "", "ftp://example.com", "file:///etc/passwd", "llm.example.com", "not a url"])("a base URL of %j is rejected before anything is asked", async (baseUrl) => {
    await expect(ask(account({ baseUrl }))).rejects.toThrow(GATEWAY_URL_REQUIRED);
    expect(GATEWAY_URL_REQUIRED).toBe("The gateway address must start with http:// or https://");
    expect(seen).toEqual([]);
    expect(sec.calls().filter((c) => c.argv[0] === "find-generic-password")).toHaveLength(0);
  });

  it("an answer past the size cap is refused, declared by its content-length or streamed without one", async () => {
    const big = "x".repeat(1_000_001);
    handler = (_q, r) => r.writeHead(200, { "content-length": String(big.length) }).end(big);
    await expect(ask()).rejects.toThrow(GATEWAY_USAGE_FAILED);
    handler = (_q, r) => {
      r.writeHead(200); // no content-length: chunked
      r.write(big);
      r.end(big);
    };
    await expect(ask()).rejects.toThrow(GATEWAY_USAGE_FAILED);
  });

  it("no saved key rejects with the no-key text and asks nothing", async () => {
    fs.writeFileSync(sec.store, "{}");
    await expect(ask()).rejects.toThrow(NO_KEY);
    expect(NO_KEY).toBe("No API key saved for this account");
    expect(seen).toEqual([]);
  });

  it.each([401, 403])("a %i answer rejects with 'The gateway refused the key' and never shows the key or the body", async (status) => {
    handler = (_req, res) => res.writeHead(status).end(JSON.stringify({ error: { message: `Authentication Error, invalid key ${KEY}` } }));
    const e = (await ask().catch((x: unknown) => x)) as Error;
    expect(e.message).toBe(GATEWAY_REFUSED);
    expect(GATEWAY_REFUSED).toBe("The gateway refused the key");
    expect(JSON.stringify(e)).not.toContain(KEY);
  });

  it.each([
    ["a 500", (_q: http.IncomingMessage, r: http.ServerResponse) => r.writeHead(500).end(`boom ${KEY}`)],
    ["a 404", (_q: http.IncomingMessage, r: http.ServerResponse) => r.writeHead(404).end("nope")],
    ["a redirect", (_q: http.IncomingMessage, r: http.ServerResponse) => r.writeHead(302, { location: "http://127.0.0.1:1/" }).end()],
    ["garbage", (_q: http.IncomingMessage, r: http.ServerResponse) => r.writeHead(200).end(`<html>${KEY}</html>`)],
    ["a body that is not an object", (_q: http.IncomingMessage, r: http.ServerResponse) => r.writeHead(200).end("[1,2]")],
    ["a dropped connection", (q: http.IncomingMessage) => q.socket.destroy()],
  ])("%s rejects with a fixed text that has neither the key nor the body", async (_name, h) => {
    handler = h as typeof handler;
    const e = (await ask().catch((x: unknown) => x)) as Error;
    expect(e.message).toBe(GATEWAY_USAGE_FAILED);
    expect(GATEWAY_USAGE_FAILED).toBe("Could not get the gateway's usage");
    expect(e.message + String(e.stack) + JSON.stringify(e)).not.toContain(KEY);
  });

  it("nothing listening rejects with the fixed text", async () => {
    await expect(ask(account({ baseUrl: "http://127.0.0.1:1" }))).rejects.toThrow(GATEWAY_USAGE_FAILED);
  });

  it("a slow answer is given up on after the limit", async () => {
    handler = () => undefined; // never answers
    const t0 = Date.now();
    await expect(createGatewayUsageFetcher({ securityPath: sec.securityPath, limitMs: 150 })(account(), new AbortController().signal)).rejects.toThrow(GATEWAY_USAGE_FAILED);
    expect(Date.now() - t0).toBeLessThan(3000);
  });

  it("an abort ends the ask at once", async () => {
    handler = () => undefined;
    const ac = new AbortController();
    const p = ask(account(), ac.signal);
    const caught = p.catch((x: unknown) => x);
    await new Promise((r) => setTimeout(r, 100));
    ac.abort();
    expect(((await caught) as Error).message).toBe("The quota check was cancelled");
  });

  it("an abort before the ask makes no request", async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(ask(account(), ac.signal)).rejects.toThrow("The quota check was cancelled");
    expect(seen).toEqual([]);
  });
});

describe("gatewayUrl", () => {
  it("is the one rule for where a key may go: http(s) only, trimmed, no trailing slashes", () => {
    expect(gatewayUrl("  https://llm.example.com/// ")).toBe("https://llm.example.com");
    // The OpenAI-compatible address a gateway shows ends in /v1; Claude Code and /key/info need the root.
    expect(gatewayUrl("https://llm.example.com/v1")).toBe("https://llm.example.com");
    expect(gatewayUrl("https://llm.example.com/V1/ ")).toBe("https://llm.example.com");
    expect(gatewayUrl("http://localhost:4000/proxy/v1")).toBe("http://localhost:4000/proxy");
    expect(gatewayUrl("https://llm.example.com/v10")).toBe("https://llm.example.com/v10");
    expect(gatewayUrl("http://localhost:4000/path")).toBe("http://localhost:4000/path");
    for (const bad of [undefined, "", "  ", "llm.example.com", "ftp://x.example.com", "file:///etc/passwd", "javascript:alert(1)", "https://"]) {
      expect(() => gatewayUrl(bad), String(bad)).toThrow(GATEWAY_URL_REQUIRED);
    }
  });
});

describe("readBodyCapped", () => {
  it("returns a body within the cap (multi-byte text intact) and refuses one past it", async () => {
    expect(await readBodyCapped(new Response("đây là tiếng Việt"), 100)).toBe("đây là tiếng Việt");
    expect(await readBodyCapped(new Response(null), 10)).toBe("");
    await expect(readBodyCapped(new Response("x".repeat(11)), 10)).rejects.toThrow("too big");
    await expect(readBodyCapped(new Response("x", { headers: { "content-length": "11" } }), 10)).rejects.toThrow("too big");
  });
});
