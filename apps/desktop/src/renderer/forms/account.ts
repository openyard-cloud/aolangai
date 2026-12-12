import type { Account, Provider } from "@aolangai/core";
import { PROVIDERS, providerInfo, providerOf } from "../view/provider.js";
import { AUTO_CONFIG_DIR } from "../../shared/api.js";

/** What the main process refuses a save with when the address changes and no key is typed (copied; ipc.test.ts keeps it in step). */
export const GATEWAY_KEY_AGAIN = "Enter the API key again when you change the gateway address";
/** Core's KEY_ASCII_ONLY, copied because the renderer must not import values from core. */
export const KEY_ASCII_ONLY = "The API key can only contain printable ASCII characters";

export type ConfigChoice = "default" | "auto" | "path";
export interface AccountDraft {
  name: string;
  provider: Provider;
  configChoice: ConfigChoice;
  configPath: string;
  model: string;
  /** API gateway only: the gateway's root address. */
  baseUrl: string;
  /** API gateway only: the key typed now; empty means none typed (an existing account keeps its saved key). Never filled from an account. */
  apiKey: string;
  /** One folder per line. */
  allowedDirs: string;
  reservePct: string;
  permissionMode: string;
  /** The "Accepting work" switch. Only an existing account can have it on: a new account always starts with it off. */
  accepting: boolean;
}
export type DraftKey = keyof AccountDraft;
export type AccountInput = Omit<Account, "id"> & { id?: string; apiKey?: string };

export const emptyDraft = (): AccountDraft => ({ name: "", provider: "claude", configChoice: "default", configPath: "", model: "", baseUrl: "", apiKey: "", allowedDirs: "", reservePct: "90", permissionMode: "", accepting: false });

export function draftFromAccount(a: Account): AccountDraft {
  return {
    name: a.name,
    provider: providerOf(a),
    configChoice: a.configDir ? "path" : "default",
    configPath: a.configDir ?? "",
    model: a.model ?? "",
    baseUrl: a.baseUrl ?? "",
    apiKey: "",
    allowedDirs: a.allowedDirs.join("\n"),
    reservePct: String(a.reservePct),
    permissionMode: a.permissionMode ?? "",
    accepting: a.accepting,
  };
}

/**
 * The account to send to the main process, or what is wrong with each field. The main process checks again
 * (duplicate names, absolute paths); this only catches what the form can see. An existing account takes its
 * "Accepting work" from the draft; a new one always sends false, because the main process starts it off whatever is sent.
 */
export function accountFromDraft(d: AccountDraft, existing: Account | undefined): { account?: AccountInput; errors: Partial<Record<DraftKey, string>> } {
  const errors: Partial<Record<DraftKey, string>> = {};
  const name = d.name.trim();
  if (name === "") errors.name = "The account needs a name";
  // A named-only account has no reserve (it runs only when named, which skips it): the field is hidden and never checked.
  const info = PROVIDERS[d.provider];
  const reserve = !info.reserve ? (existing?.reservePct ?? 90) : d.reservePct.trim() === "" ? Number.NaN : Number(d.reservePct);
  if (!Number.isInteger(reserve) || reserve < 0 || reserve > 100) errors.reservePct = "The reserve must be a whole number from 0 to 100";
  let configDir: string | undefined;
  // Such an account has no config dir: its CLI keeps its own login, so what the Claude fields hold is ignored.
  if (!info.claudeConfigDir) {
    configDir = undefined;
  } else if (d.provider === "gateway") {
    // Not a field of the form: a new account gets its own profile folder, an existing one keeps its own.
    configDir = existing ? existing.configDir : AUTO_CONFIG_DIR;
  } else if (d.configChoice === "auto") {
    if (existing) errors.configChoice = '"auto" can only be used when creating a new account';
    else configDir = AUTO_CONFIG_DIR;
  } else if (d.configChoice === "path") {
    configDir = d.configPath.trim();
    if (configDir === "") errors.configPath = "Enter the path of the config dir, or choose the default";
  }
  const gateway = d.provider === "gateway";
  const baseUrl = d.baseUrl.trim();
  const apiKey = d.apiKey.trim();
  if (gateway) {
    if (!isHttpUrl(baseUrl)) errors.baseUrl = "The address must start with http:// or https://";
    if (d.model.trim() === "") errors.model = "Choose or enter the model";
    if (apiKey === "" && !existing) errors.apiKey = "Enter the API key";
    else if (apiKey === "" && existing && baseUrl.replace(/\/+$/, "") !== (existing.baseUrl ?? "").replace(/\/+$/, "")) errors.apiKey = GATEWAY_KEY_AGAIN;
    else if (!/^[\x20-\x7E]*$/.test(apiKey)) errors.apiKey = KEY_ASCII_ONLY;
  }
  if (Object.keys(errors).length > 0) return { errors };
  const model = d.model.trim();
  const permissionMode = d.permissionMode.trim();
  return {
    errors,
    account: {
      ...(existing ? { id: existing.id } : {}),
      name,
      provider: d.provider,
      ...(configDir !== undefined ? { configDir } : {}),
      ...(model !== "" ? { model } : {}),
      ...(gateway ? { baseUrl } : {}),
      ...(gateway && apiKey !== "" ? { apiKey } : {}),
      accepting: existing ? d.accepting : false,
      allowedDirs: d.allowedDirs.split("\n").map((x) => x.trim()).filter(Boolean),
      reservePct: reserve,
      ...(permissionMode !== "" ? { permissionMode } : {}),
    },
  };
}

/** The Provider select: the value stored on the account and the name the owner sees. */
export const PROVIDER_OPTIONS: [Provider, string][] = (["claude", "antigravity", "cursor", "gateway"] as const).map((p) => [p, PROVIDERS[p].label]);

const PERMISSION_MODES: [string, string][] = [
  ["", "app default (acceptEdits)"],
  ["acceptEdits", "acceptEdits"],
  ["auto", "auto"],
  ["default", "default"],
  ["plan", "plan"],
];
const AGY_MODES: [string, string][] = [
  ["", "accept-edits (default)"],
  ["auto", "auto"],
];
/** Options of the permission-mode select (none for a provider without modes); a stored value that is not one of the fixed modes is listed too, so the select shows the truth. */
export function permissionOptions(current: string, provider: Provider = "claude"): [string, string][] {
  if (PROVIDERS[provider].modes === null) return [];
  const fixed = provider === "antigravity" ? AGY_MODES : PERMISSION_MODES;
  const stored = current.trim();
  return stored === "" || fixed.some(([v]) => v === stored) ? fixed : [...fixed, [stored, `${stored} (stored value)`]];
}

/** A provider that has room for one account only: Gemini and Cursor (one login of their own CLI), the API gateway (one key). */
export const oneAccountOnly = (p: Provider): boolean => !PROVIDERS[p].claudeConfigDir || p === "gateway";
/** How the "Only one … account is supported" text calls the provider. */
export const oneAccountName = (p: Provider): string => (p === "gateway" ? PROVIDERS[p].label : (PROVIDERS[p].short ?? PROVIDERS[p].label));

function isHttpUrl(s: string): boolean {
  try {
    const { protocol } = new URL(s);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}
