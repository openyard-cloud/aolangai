import { providerOf, type Account, type Provider } from "./types.js";

/** What differs between the providers (the CLIs that run an account). Every provider check reads this table. */
export interface ProviderInfo {
  /** The name the owner sees (Settings, the provider choice). */
  label: string;
  /** The name `status` and messages add after an account's name; Claude has none. */
  short?: string;
  /** The command that runs the account's worker. */
  cli: "claude" | "agy" | "agent";
  /** Used only when named (--account): never chosen automatically, and a retry stays on the account. */
  namedOnly: boolean;
  /** The account can have a Claude config dir (CLAUDE_CONFIG_DIR); the others keep their own login. */
  claudeConfigDir: boolean;
  /** The account's reserve (stop taking work at N % used) applies. */
  reserve: boolean;
  /** The worker permission modes the account takes (the empty one is the default); null = no choice. */
  modes: readonly string[] | null;
  /** The model field's example. */
  modelPlaceholder: string;
}

export const PROVIDERS: Record<Provider, ProviderInfo> = {
  claude: {
    label: "Claude Code",
    cli: "claude",
    namedOnly: false,
    claudeConfigDir: true,
    reserve: true,
    modes: ["acceptEdits", "auto", "default", "plan", "bypassPermissions", "dontAsk"],
    modelPlaceholder: "",
  },
  antigravity: {
    label: "Gemini (Antigravity)",
    short: "Gemini",
    cli: "agy",
    namedOnly: true,
    claudeConfigDir: false,
    reserve: false,
    modes: ["", "accept-edits", "auto"],
    modelPlaceholder: "gemini-4-hydrogen-high",
  },
  cursor: {
    label: "Cursor",
    short: "Cursor",
    cli: "agent",
    namedOnly: true,
    claudeConfigDir: false,
    reserve: false,
    modes: null,
    modelPlaceholder: "auto",
  },
};

/** The table row of an account's provider (an account saved before providers existed is Claude). */
export const providerInfo = (a: Pick<Account, "provider">): ProviderInfo => PROVIDERS[providerOf(a)];
