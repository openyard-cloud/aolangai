import { expect, test } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Account } from "@aolangai/core";
import { account } from "../../testing.js";
import { AccountsPane, deleteConfirmText } from "./AccountsPane.js";

const feedback = { report: () => {}, notify: () => {} } as never;
const html = (accounts: Account[]) => renderToStaticMarkup(createElement(AccountsPane, { accounts, statuses: [], desktopAccountId: undefined, feedback }));

test("a Gemini row says agy keeps its own login and settings in ~/.gemini", () => {
  const h = html([account({ id: "g", name: "G", provider: "antigravity" })]);
  expect(h).toContain('title="agy keeps its own login and settings in ~/.gemini"');
  expect(h).toContain(">Gemini (Antigravity)<");
});

test("a Cursor row says agent keeps its own login and settings in ~/.cursor", () => {
  const h = html([account({ id: "u", name: "U", provider: "cursor" })]);
  expect(h).toContain('title="agent keeps its own login and settings in ~/.cursor"');
  expect(h).toContain(">Cursor<");
});

test("a Claude row shows its config dir, not a provider tooltip", () => {
  const h = html([account({ id: "c", configDir: "/Users/x/.claude-b" })]);
  expect(h).toContain("/Users/x/.claude-b");
  expect(h).not.toContain("keeps its own login");
});

test("an API gateway row shows the gateway address, a Check button, and no Log in button", () => {
  const h = html([account({ id: "g", name: "G", provider: "gateway", baseUrl: "https://llm.example.com", configDir: "/u/profiles/g" })]);
  expect(h).toContain("https://llm.example.com");
  expect(h).not.toContain("/u/profiles/g");
  expect(h).toContain(">Check<");
  expect(h).toContain(">Open settings.json<");
  expect(h).not.toContain(">Log in<");
  expect(html([account({ id: "c" })])).toContain(">Log in<");
});

test("the delete confirmation of an API gateway account says its Keychain key is removed; another account's does not", () => {
  expect(deleteConfirmText(account({ id: "g", name: "G", provider: "gateway" }))).toBe('Delete account "G"? Its API key is removed from the Keychain. Its past runs stay in the history.');
  expect(deleteConfirmText(account({ id: "c", name: "C" }))).toBe('Delete account "C"? Its past runs stay in the history.');
});
