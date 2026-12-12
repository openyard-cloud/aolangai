import { expect, test } from "vitest";
import { PROVIDERS as corePROVIDERS, providerInfoOf as coreProviderInfoOf, providerOf as coreProviderOf } from "@aolangai/core";
import { PROVIDERS, cliName, providerInfo, providerInfoOf, providerOf } from "./provider.js";

test("providerOf matches core's rule", () => {
  for (const a of [{}, { provider: "claude" as const }, { provider: "antigravity" as const }, { provider: "cursor" as const }, { provider: "gateway" as const }]) expect(providerOf(a)).toBe(coreProviderOf(a));
});

test("the renderer's provider table equals core's", () => {
  expect(PROVIDERS).toEqual(corePROVIDERS);
});

test("providerInfo reads the table by the account's provider", () => {
  expect(providerInfo({})).toBe(PROVIDERS.claude);
  expect(providerInfo({ provider: "cursor" })).toBe(PROVIDERS.cursor);
});

test("cliName: Claude Code for Claude, the command for the others", () => {
  expect(cliName("claude")).toBe("Claude Code");
  expect(cliName("antigravity")).toBe("agy");
  expect(cliName("cursor")).toBe("agent");
  expect(cliName("gateway")).toBe("Claude Code");
});

test("an unknown provider gets core's safe row, and the owner sees its own name as the program", () => {
  for (const p of ["mystery", "constructor", "claude", "cursor"]) expect(providerInfoOf(p)).toEqual(coreProviderInfoOf(p));
  expect(providerInfo({ provider: "mystery" as never }).cli).toBe("none");
  expect(cliName("mystery" as never)).toBe("mystery");
});
