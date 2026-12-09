import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { gatewayUrl } from "@aolangai/core";
import { fetchGatewayModels } from "./gateway-models.js";

const KEY = "sk-test-123";
let server: http.Server;
let base: string;
let seen: { url: string; auth: string | undefined }[];
let handler: (req: http.IncomingMessage, res: http.ServerResponse) => void;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    seen.push({ url: req.url ?? "", auth: req.headers.authorization });
    handler(req, res);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});
beforeEach(() => {
  seen = [];
  handler = (_req, res) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ object: "list", data: [{ id: "deepseek-flash", object: "model" }, { id: "kimi" }, { id: "kimi" }, { nope: 1 }, { id: "" }, { id: 7 }] }));
});

test("asks GET <base>/v1/models with the key as a Bearer token and returns the distinct ids", async () => {
  expect(await fetchGatewayModels(`${base}/`, KEY)).toEqual(["deepseek-flash", "kimi"]);
  expect(seen).toEqual([{ url: "/v1/models", auth: `Bearer ${KEY}` }]);
});

test("401 and 403 say the gateway refused the key; another status or a bad body says the models could not be read; none carries the key", async () => {
  for (const status of [401, 403]) {
    handler = (_q, res) => res.writeHead(status).end(`bad ${KEY}`);
    await expect(fetchGatewayModels(base, KEY)).rejects.toThrow(/^The gateway refused the key$/);
  }
  for (const reply of [(res: http.ServerResponse) => res.writeHead(500).end(KEY), (res: http.ServerResponse) => res.writeHead(200).end("not json"), (res: http.ServerResponse) => res.writeHead(200).end(JSON.stringify({ data: "x" }))]) {
    handler = (_q, res) => reply(res);
    const e = await fetchGatewayModels(base, KEY).catch((x: Error) => x);
    expect(e).toBeInstanceOf(Error);
    expect((e as Error).message).toBe("Could not get the gateway's models");
  }
});

test("a redirect is not followed, so the key goes only to the typed address", async () => {
  handler = (_q, res) => res.writeHead(302, { location: "http://127.0.0.1:1/steal" }).end();
  await expect(fetchGatewayModels(base, KEY)).rejects.toThrow("Could not get the gateway's models");
  expect(seen).toHaveLength(1);
});

test("a base address that is not http or https, and a gateway that is too slow, are refused", async () => {
  await expect(fetchGatewayModels("ftp://x.example.com", KEY)).rejects.toThrow("The gateway address must start with http:// or https://");
  handler = () => undefined;
  await expect(fetchGatewayModels(base, KEY, { limitMs: 50 })).rejects.toThrow("Could not get the gateway's models");
});

test("an answer past the size cap is refused with the fixed text, declared by content-length or streamed; the address check is core's", async () => {
  const big = "x".repeat(1_000_001);
  handler = (_q, res) => res.writeHead(200, { "content-length": String(big.length) }).end(big);
  await expect(fetchGatewayModels(base, KEY)).rejects.toThrow("Could not get the gateway's models");
  handler = (_q, res) => {
    res.writeHead(200);
    res.write(big);
    res.end(big);
  };
  await expect(fetchGatewayModels(base, KEY)).rejects.toThrow("Could not get the gateway's models");
  expect(() => gatewayUrl("ftp://x")).toThrow("The gateway address must start with http:// or https://");
});
