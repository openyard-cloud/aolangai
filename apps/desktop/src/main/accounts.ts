import path from "node:path";
import { PROVIDERS, gatewayUrl, normalizeConfigDir, providerInfo, providerOf, type Account } from "@aolangai/core";

export { normalizeConfigDir };

const DEFAULT_RESERVE_PCT = 90;
const HOME_PREFIX = /^~(\/|$)/;

const isAbsoluteOrHome = (p: string) => path.isAbsolute(p) || HOME_PREFIX.test(p);

export type AccountInput = Omit<Account, "id"> & { id?: string };

/**
 * Checks an account the owner typed in (with an error per problem) and returns it cleaned up: trimmed name, defaults for
 * missing fields. `others` are the accounts it must not collide with (every account except itself). Pure: the caller
 * decides the id, resolves "auto" and sets `accepting`. `existing` is the stored account being saved: a permission mode it
 * already has is kept even when the list of modes no longer has it, so the account can still be toggled; only a changed
 * mode is checked.
 */
export function cleanAccount(input: AccountInput, others: Account[], existing?: Account): Omit<Account, "id" | "accepting"> {
  const name = (input.name ?? "").trim();
  if (!name) throw new Error("The account needs a name");
  if (others.some((o) => o.name.trim().toLowerCase() === name.toLowerCase())) throw new Error(`An account named "${name}" already exists`);

  const reservePct = input.reservePct ?? DEFAULT_RESERVE_PCT;
  if (!Number.isInteger(reservePct) || reservePct < 0 || reservePct > 100) throw new Error("The reserve must be a whole number from 0 to 100");

  const allowedDirs = (input.allowedDirs ?? []).map((d) => d.trim());
  for (const d of allowedDirs) {
    if (!isAbsoluteOrHome(d)) throw new Error(`The folder "${d}" must be a full path (starting with / or ~)`);
  }

  const provider = providerOf(input);
  if (!Object.prototype.hasOwnProperty.call(PROVIDERS, provider)) throw new Error(`Unknown provider "${String(provider)}"`);
  const info = PROVIDERS[provider];
  // A provider with no Claude config dir keeps one login of its own (agy, agent), so it has one account; so does the API gateway (one key, one budget).
  if ((!info.claudeConfigDir || provider === "gateway") && others.some((o) => providerOf(o) === provider)) {
    throw new Error(`Only one ${provider === "gateway" ? info.label : (info.short ?? info.label)} account is supported`);
  }

  // Such an account has no config dir and cannot clash on one.
  let configDir: string | undefined;
  if (info.claudeConfigDir) {
    configDir = input.configDir?.trim() || undefined;
    if (configDir !== undefined && !isAbsoluteOrHome(configDir)) {
      throw new Error("The config dir must be left empty or be a full path (starting with / or ~)");
    }
    const dir = normalizeConfigDir(configDir);
    const clash = others.find((o) => providerInfo(o).claudeConfigDir && normalizeConfigDir(o.configDir) === dir);
    if (clash) throw new Error(`Account "${clash.name}" already uses this config dir`);
  }

  const model = input.model?.trim() || undefined;
  let baseUrl: string | undefined;
  if (provider === "gateway") {
    baseUrl = gatewayUrl(input.baseUrl);
    if (model === undefined) throw new Error("The API gateway account needs a model");
  }
  const permissionMode = input.permissionMode?.trim() || undefined;
  if (permissionMode !== undefined && permissionMode !== existing?.permissionMode?.trim()) {
    if (info.modes === null) throw new Error(`${info.label} has no permission mode to choose`);
    if (!info.modes.includes(permissionMode)) throw new Error(`The permission mode "${permissionMode}" is not one of: ${info.modes.filter(Boolean).join(", ")}`);
  }
  return {
    name,
    provider,
    ...(configDir !== undefined ? { configDir } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(baseUrl !== undefined ? { baseUrl } : {}),
    allowedDirs,
    reservePct,
    ...(permissionMode !== undefined ? { permissionMode } : {}),
  };
}
