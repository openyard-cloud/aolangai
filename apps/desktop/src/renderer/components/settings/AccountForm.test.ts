import { expect, test } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Account, Provider } from "@aolangai/core";
import { account } from "../../testing.js";
import { AccountForm, GatewayModelField } from "./AccountForm.js";

const html = (props: { existing?: Account; taken?: ReadonlySet<Provider> }) => renderToStaticMarkup(createElement(AccountForm, { onDone: () => {}, ...props }));

test("the Add form offers Gemini while there is none", () => {
  const h = html({});
  expect(h).toMatch(/<option value="antigravity">Gemini \(Antigravity\)<\/option>/);
  expect(h).not.toContain("Only one Gemini account is supported");
});

test("the Add form disables the Gemini option once a Gemini account exists, and says why", () => {
  const h = html({ taken: new Set<Provider>(["antigravity"]) });
  expect(h).toMatch(/<option value="antigravity" disabled="">Gemini \(Antigravity\)<\/option>/);
  expect(h).toContain("Only one Gemini account is supported");
  expect(h).toMatch(/<option value="claude"[^>]*>Claude Code<\/option>/);
});

test("the Reserve field is shown for a Claude account and hidden for a Gemini one", () => {
  expect(html({ existing: account({ id: "c" }) })).toContain("Reserve (%)");
  const g = html({ existing: account({ id: "g", name: "Gemini", provider: "antigravity" }) });
  expect(g).not.toContain("Reserve (%)");
  expect(g).toContain("Worker permission mode");
});

test("a Cursor account has no config dir, reserve or permission mode to edit", () => {
  const h = html({ existing: account({ id: "u", name: "Cursor", provider: "cursor" }) });
  expect(h).not.toContain("Reserve (%)");
  expect(h).not.toContain("Worker permission mode");
  expect(h).not.toContain("Claude Code config dir");
  expect(h).toContain("Cursor works through agent");
  expect(h).toContain('placeholder="auto"');
});

test("the Add form offers Cursor while there is none, and disables it once one exists, with the hint", () => {
  const free = html({});
  expect(free).toMatch(/<option value="cursor">Cursor<\/option>/);
  expect(free).not.toContain("Only one Cursor account is supported");
  const taken = html({ taken: new Set<Provider>(["cursor"]) });
  expect(taken).toMatch(/<option value="cursor" disabled="">Cursor<\/option>/);
  expect(taken).toContain("Only one Cursor account is supported");
  expect(taken).toMatch(/<option value="antigravity">Gemini \(Antigravity\)<\/option>/);
  expect(taken).not.toContain("Only one Gemini account is supported");
});

test("editing the existing Cursor account does not disable its own provider", () => {
  const h = html({ existing: account({ id: "u", name: "Cursor", provider: "cursor" }), taken: new Set<Provider>(["cursor"]) });
  expect(h).not.toContain('<p class="hint">Only one Cursor account is supported</p>');
  expect(h).not.toMatch(/<option value="cursor" disabled/);
});

// ---- API gateway

const gateway = (o: Partial<Account> = {}) => account({ id: "g", name: "API", provider: "gateway", baseUrl: "https://llm.example.com", model: "deepseek-flash", configDir: "/u/profiles/g", ...o });

test("the Add form offers the API gateway while there is none, and disables it once one exists, with the hint", () => {
  const free = html({});
  expect(free).toMatch(/<option value="gateway">API gateway<\/option>/);
  expect(free).not.toContain("Only one API gateway account is supported");
  const taken = html({ taken: new Set<Provider>(["gateway"]) });
  expect(taken).toMatch(/<option value="gateway" disabled="">API gateway<\/option>/);
  expect(taken).toContain("Only one API gateway account is supported");
  expect(taken).not.toContain("Only one API account");
});

test("a gateway form has Base URL, Model (text until models are loaded), a password API key, and no config dir or reserve", () => {
  const h = html({ existing: gateway() });
  expect(h).toContain("Base URL");
  expect(h).toContain('value="https://llm.example.com"');
  expect(h).toMatch(/<input[^>]*type="password"/);
  expect(h).toContain("leave empty to keep the saved key; enter it again if you change the Base URL");
  expect(h).toContain('placeholder="deepseek-flash"');
  expect(h).not.toContain("Claude Code config dir");
  expect(h).not.toContain("Reserve (%)");
  expect(h).toContain("Worker permission mode");
  expect(h).toContain("Only one API gateway account is supported");
});

test("a gateway form's Base URL shows the example address as a placeholder and has no prefilled company address", () => {
  const h = html({ existing: gateway({ baseUrl: undefined }) });
  expect(h).toContain('placeholder="https://llm.example.com"');
  expect(h).toMatch(/<input[^>]*placeholder="https:\/\/llm.example.com"[^>]*value=""|<input[^>]*value=""[^>]*placeholder="https:\/\/llm.example.com"/);
});

test("the key field of an edited gateway account never holds a value", () => {
  const g = html({ existing: gateway() });
  expect(g).not.toMatch(/type="password"[^>]*value="[^"]/);
  expect(g).not.toMatch(/value="[^"]+"[^>]*type="password"/);
});

test("GatewayModelField: a select of the gateway's models when there are some (the stored one stays selectable), else a text field", () => {
  const sel = renderToStaticMarkup(createElement(GatewayModelField, { value: "kimi", models: ["deepseek-flash", "kimi"], placeholder: "deepseek-flash", onChange: () => {} }));
  expect(sel).toMatch(/<select/);
  expect(sel).toMatch(/<option value="kimi" selected="">kimi<\/option>/);
  expect(sel).toContain('<option value="deepseek-flash">deepseek-flash</option>');
  const stale = renderToStaticMarkup(createElement(GatewayModelField, { value: "old-model", models: ["kimi"], placeholder: "", onChange: () => {} }));
  expect(stale).toContain('<option value="old-model" selected="">old-model (not listed)</option>');
  expect(stale).toContain('<option value="">Choose a model</option>');
  const text = renderToStaticMarkup(createElement(GatewayModelField, { value: "m", models: undefined, placeholder: "deepseek-flash", onChange: () => {} }));
  expect(text).toMatch(/<input[^>]*value="m"/);
  expect(text).not.toContain("<select");
});
