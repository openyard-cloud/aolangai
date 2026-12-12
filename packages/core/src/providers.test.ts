import { expect, test } from "vitest";
import { PROVIDERS, providerInfo, providerInfoOf } from "./providers.js";

test("the table holds today's Claude and Gemini rules and Cursor's", () => {
  expect(PROVIDERS.claude).toEqual({
    label: "Claude Code", cli: "claude", namedOnly: false, claudeConfigDir: true, reserve: true,
    modes: ["acceptEdits", "auto", "default", "plan", "bypassPermissions", "dontAsk"], modelPlaceholder: "", skill: true,
  });
  expect(PROVIDERS.antigravity).toEqual({
    label: "Gemini (Antigravity)", short: "Gemini", cli: "agy", namedOnly: true, claudeConfigDir: false, reserve: false,
    modes: ["", "accept-edits", "auto"], modelPlaceholder: "gemini-4-hydrogen-high", skill: false,
  });
  expect(PROVIDERS.cursor).toEqual({
    label: "Cursor", short: "Cursor", cli: "agent", namedOnly: true, claudeConfigDir: false, reserve: false,
    modes: null, modelPlaceholder: "auto", askEveryMs: 15 * 60_000, skill: false,
  });
  expect(PROVIDERS.gateway).toEqual({
    label: "API gateway", short: "API", cli: "claude", namedOnly: true, claudeConfigDir: true, reserve: false,
    modes: PROVIDERS.claude.modes, modelPlaceholder: "deepseek-flash", skill: false, askEveryMs: 5 * 60_000,
  });
});

test("providerInfo: an account without a provider is Claude", () => {
  expect(providerInfo({})).toBe(PROVIDERS.claude);
  expect(providerInfo({ provider: "claude" })).toBe(PROVIDERS.claude);
  expect(providerInfo({ provider: "antigravity" })).toBe(PROVIDERS.antigravity);
  expect(providerInfo({ provider: "cursor" })).toBe(PROVIDERS.cursor);
  expect(providerInfo({ provider: "gateway" })).toBe(PROVIDERS.gateway);
});

test("an unknown provider (a newer build's database, a bad message) gets a safe row: no executable, named only, no reserve", () => {
  const unknown = { provider: "mystery" } as never;
  expect(providerInfo(unknown)).toEqual({ label: "mystery", cli: "none", namedOnly: true, claudeConfigDir: false, reserve: false, modes: null, modelPlaceholder: "", skill: false });
  expect(providerInfoOf("mystery")).toEqual(providerInfo(unknown));
  expect(providerInfoOf("constructor").cli).toBe("none"); // not a property of the table object
  expect(providerInfoOf("cursor")).toBe(PROVIDERS.cursor);
});
