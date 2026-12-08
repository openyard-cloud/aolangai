import { expect, test } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Account } from "@aolangai/core";
import { account } from "../../testing.js";
import { AccountForm } from "./AccountForm.js";

const html = (props: { existing?: Account; geminiExists?: boolean }) => renderToStaticMarkup(createElement(AccountForm, { onDone: () => {}, ...props }));

test("the Add form offers Gemini while there is none", () => {
  const h = html({});
  expect(h).toMatch(/<option value="antigravity">Gemini \(Antigravity\)<\/option>/);
  expect(h).not.toContain("Only one Gemini account is supported");
});

test("the Add form disables the Gemini option once a Gemini account exists, and says why", () => {
  const h = html({ geminiExists: true });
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
