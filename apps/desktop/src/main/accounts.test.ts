import { expect, test } from "vitest";
import type { Account } from "@aolangai/core";
import { cleanAccount, type AccountInput } from "./accounts.js";

const claude = (o: Partial<Account> = {}): Account => ({ id: "c1", name: "Personal", accepting: true, allowedDirs: [], reservePct: 90, ...o });
const gemini = (o: Partial<AccountInput> = {}): AccountInput => ({ name: "Gemini", provider: "antigravity", accepting: false, allowedDirs: [], reservePct: 90, ...o });

test("cleanAccount keeps the provider; a claude account stays claude", () => {
  expect(cleanAccount({ ...claude(), provider: "claude" }, [])).toMatchObject({ provider: "claude" });
  expect(cleanAccount(gemini(), [])).toMatchObject({ provider: "antigravity", name: "Gemini" });
});

test("cleanAccount: an antigravity account is saved without its config dir", () => {
  const cleaned = cleanAccount(gemini({ configDir: "/tmp/not-for-agy" }), []);
  expect(cleaned).not.toHaveProperty("configDir");
});

test("cleanAccount: two Gemini accounts do not clash on the (missing) config dir and one that clashes with ~/.claude is fine", () => {
  expect(() => cleanAccount(gemini(), [claude()])).not.toThrow();
  expect(() => cleanAccount({ ...claude(), name: "Other", provider: "claude" }, [{ ...claude({ id: "g1", name: "Gemini" }), provider: "antigravity" }])).not.toThrow();
});

test("cleanAccount refuses a second antigravity account", () => {
  const first: Account = { ...claude({ id: "g1", name: "Gemini" }), provider: "antigravity" };
  expect(() => cleanAccount(gemini({ name: "Gemini 2" }), [first])).toThrow("Only one Gemini account is supported");
});

test("cleanAccount: antigravity permission mode is empty, accept-edits or auto; plan and Claude's modes are refused", () => {
  for (const ok of [undefined, "", "accept-edits", "auto"]) {
    expect(() => cleanAccount(gemini({ permissionMode: ok }), [])).not.toThrow();
  }
  for (const bad of ["plan", "acceptEdits", "default"]) {
    expect(() => cleanAccount(gemini({ permissionMode: bad }), [])).toThrow(/permission mode/i);
  }
});

test("cleanAccount: Claude accounts keep today's modes; agy's accept-edits is not one of them", () => {
  for (const ok of [undefined, "acceptEdits", "auto", "default", "plan", "bypassPermissions", "dontAsk"]) {
    expect(() => cleanAccount(claude({ permissionMode: ok }), [])).not.toThrow();
  }
  expect(() => cleanAccount(claude({ permissionMode: "accept-edits" }), [])).toThrow(/permission mode/i);
});

test("cleanAccount: a mode the account already has stored is accepted even if the list no longer has it; a changed value is still checked", () => {
  const stored = claude({ permissionMode: "legacyMode" });
  expect(() => cleanAccount({ ...stored }, [], stored)).not.toThrow();
  expect(cleanAccount({ ...stored }, [], stored)).toMatchObject({ permissionMode: "legacyMode" });
  expect(() => cleanAccount({ ...stored, permissionMode: "otherLegacy" }, [], stored)).toThrow(/permission mode/i);
  expect(() => cleanAccount({ ...stored, permissionMode: "auto" }, [], stored)).not.toThrow();
  const storedGemini: Account = { ...claude({ id: "g1", name: "Gemini", permissionMode: "plan" }), provider: "antigravity" };
  expect(() => cleanAccount(gemini({ permissionMode: "plan" }), [], storedGemini)).not.toThrow();
  expect(() => cleanAccount(gemini({ permissionMode: "plan" }), [])).toThrow(/permission mode/i);
});

const cursor = (o: Partial<AccountInput> = {}): AccountInput => ({ name: "Cursor", provider: "cursor", accepting: false, allowedDirs: [], reservePct: 90, ...o });

test("cleanAccount: a Cursor account is saved without a config dir and with no permission mode choice", () => {
  const cleaned = cleanAccount(cursor({ configDir: "/tmp/not-for-agent" }), []);
  expect(cleaned).toMatchObject({ provider: "cursor", name: "Cursor" });
  expect(cleaned).not.toHaveProperty("configDir");
  expect(() => cleanAccount(cursor({ permissionMode: "auto" }), [])).toThrow(/permission mode/i);
  expect(() => cleanAccount(cursor({ permissionMode: "" }), [])).not.toThrow();
});

test("cleanAccount refuses a second Cursor account; a Gemini and a Cursor account may live together", () => {
  const first: Account = { ...claude({ id: "u1", name: "Cursor" }), provider: "cursor" };
  expect(() => cleanAccount(cursor({ name: "Cursor 2" }), [first])).toThrow("Only one Cursor account is supported");
  const gem: Account = { ...claude({ id: "g1", name: "Gemini" }), provider: "antigravity" };
  expect(() => cleanAccount(cursor(), [gem])).not.toThrow();
  expect(() => cleanAccount(gemini(), [first])).not.toThrow();
});

test("cleanAccount refuses a provider this build does not know", () => {
  expect(() => cleanAccount({ ...claude(), provider: "mystery" as never }, [])).toThrow('Unknown provider "mystery"');
  expect(() => cleanAccount({ ...claude(), provider: "constructor" as never }, [])).toThrow('Unknown provider "constructor"');
});

test("cleanAccount: a stored account of an unknown provider does not break the config dir check of another", () => {
  const odd: Account = { ...claude({ id: "o1", name: "Odd" }), provider: "mystery" as never };
  expect(() => cleanAccount({ ...claude(), name: "Other", provider: "claude" }, [odd])).not.toThrow();
});

// ---- API gateway
const gateway = (o: Partial<AccountInput> = {}): AccountInput => ({ name: "Gateway", provider: "gateway", baseUrl: "https://llm.example.com", model: "deepseek-flash", accepting: false, allowedDirs: [], reservePct: 90, ...o });

test("cleanAccount: a gateway account keeps its base URL (no trailing slash) and model and has a config dir like Claude", () => {
  expect(cleanAccount(gateway({ baseUrl: "  https://llm.example.com/// ", configDir: "/tmp/gw" }), [])).toMatchObject({ provider: "gateway", baseUrl: "https://llm.example.com", model: "deepseek-flash", configDir: "/tmp/gw" });
});

test("cleanAccount: a gateway base URL must be http or https", () => {
  for (const bad of [undefined, "", "   ", "llm.example.com", "ftp://llm.example.com", "file:///etc/passwd", "javascript:alert(1)", "https://"]) {
    expect(() => cleanAccount(gateway({ baseUrl: bad }), []), String(bad)).toThrow("The gateway address must start with http:// or https://");
  }
  expect(cleanAccount(gateway({ baseUrl: "http://localhost:4000" }), [])).toMatchObject({ baseUrl: "http://localhost:4000" });
});

test("cleanAccount: a gateway account needs a model", () => {
  expect(() => cleanAccount(gateway({ model: undefined }), [])).toThrow("The API gateway account needs a model");
  expect(() => cleanAccount(gateway({ model: "  " }), [])).toThrow("The API gateway account needs a model");
});

test("cleanAccount refuses a second gateway account, even with another config dir", () => {
  const first: Account = { ...claude({ id: "g1", name: "Gateway", configDir: "/tmp/g1" }), provider: "gateway", baseUrl: "https://x.example.com", model: "m" };
  expect(() => cleanAccount(gateway({ name: "Gateway 2", configDir: "/tmp/g2" }), [first])).toThrow("Only one API gateway account is supported");
  expect(() => cleanAccount(gateway({ name: "Gateway 2", configDir: "/tmp/gw" }), [claude()])).not.toThrow();
});

test("cleanAccount: a base URL on a Claude, Gemini or Cursor account is dropped", () => {
  expect(cleanAccount({ ...claude(), baseUrl: "https://x.example.com" }, [])).not.toHaveProperty("baseUrl");
  expect(cleanAccount(gemini({ baseUrl: "https://x.example.com" }), [])).not.toHaveProperty("baseUrl");
});
