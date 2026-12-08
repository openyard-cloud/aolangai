import { expect, test } from "vitest";
import { PROVIDERS as corePROVIDERS, providerOf as coreProviderOf } from "@aolangai/core";
import { PROVIDERS, providerInfo, providerOf } from "./provider.js";

test("providerOf matches core's rule", () => {
  for (const a of [{}, { provider: "claude" as const }, { provider: "antigravity" as const }, { provider: "cursor" as const }]) expect(providerOf(a)).toBe(coreProviderOf(a));
});

test("the renderer's provider table equals core's", () => {
  expect(PROVIDERS).toEqual(corePROVIDERS);
});

test("providerInfo reads the table by the account's provider", () => {
  expect(providerInfo({})).toBe(PROVIDERS.claude);
  expect(providerInfo({ provider: "cursor" })).toBe(PROVIDERS.cursor);
});
