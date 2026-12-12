import { providerOf, type Account, type Provider } from "./types.js";

/** What differs between the providers (the CLIs that run an account). Every provider check reads this table. */
export interface ProviderInfo {
  /** The name the owner sees (Settings, the provider choice). */
  label: string;
  /** The name `status` and messages add after an account's name; Claude has none. */
  short?: string;
  /** The command that runs the account's worker; "none" for a provider this build does not know (its accounts never run). */
  cli: "claude" | "agy" | "agent" | "none";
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
  /** The account gets its own copy of the aolangai skill (the Claude Code skill that delegates work); the others never read it. */
  skill: boolean;
  /** The least time between two reads of the account's quota (undefined: it is read every poll); its numbers are not old before this plus 5 minutes. */
  askEveryMs?: number;
}

/** A Cursor ask starts agent's screen (some seconds): the poller and a run ask at most this often, a failed ask included. */
export const CURSOR_ASK_EVERY_MS = 15 * 60_000;

/** An API gateway's budgets are read at most this often (the numbers move slowly). */
export const GATEWAY_ASK_EVERY_MS = 5 * 60_000;

export const PROVIDERS: Record<Provider, ProviderInfo> = {
  claude: {
    label: "Claude Code",
    cli: "claude",
    namedOnly: false,
    claudeConfigDir: true,
    reserve: true,
    modes: ["acceptEdits", "auto", "default", "plan", "bypassPermissions", "dontAsk"],
    modelPlaceholder: "",
    skill: true,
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
    skill: false,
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
    askEveryMs: CURSOR_ASK_EVERY_MS,
    skill: false,
  },
  gateway: {
    label: "API gateway",
    short: "API",
    cli: "claude",
    namedOnly: true,
    claudeConfigDir: true, // an app profile dir (automatic), so the account never reads ~/.claude's settings or login
    reserve: false,
    modes: ["acceptEdits", "auto", "default", "plan", "bypassPermissions", "dontAsk"],
    modelPlaceholder: "deepseek-flash",
    askEveryMs: GATEWAY_ASK_EVERY_MS,
    skill: false,
  },
};

/**
 * The table row of a provider. A value this build does not know (a database from a newer build, a bad IPC message) gets
 * a safe row: no executable, so its account is "not installed" and never runs, named only, no reserve.
 */
export const providerInfoOf = (provider: string): ProviderInfo =>
  Object.prototype.hasOwnProperty.call(PROVIDERS, provider)
    ? PROVIDERS[provider as Provider]
    : { label: provider, cli: "none", namedOnly: true, claudeConfigDir: false, reserve: false, modes: null, modelPlaceholder: "", skill: false };

/** The table row of an account's provider (an account saved before providers existed is Claude). */
export const providerInfo = (a: Pick<Account, "provider">): ProviderInfo => providerInfoOf(providerOf(a));
