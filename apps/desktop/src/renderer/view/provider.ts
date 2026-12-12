import type { Account, Provider, ProviderInfo } from "@aolangai/core";

/**
 * An account's provider; an account saved before providers existed is Claude. Same rule as core's `providerOf`,
 * copied because the renderer must not import values from the core barrel (no-core-values.test.ts); provider.test.ts
 * keeps the two in step.
 */
export const providerOf = (a: Pick<Account, "provider">): Provider => a.provider ?? "claude";

/** Core's provider table (packages/core/src/providers.ts), copied for the same reason; provider.test.ts asserts they are equal. */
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
    askEveryMs: 15 * 60_000,
    skill: false,
  },
  gateway: {
    label: "API gateway",
    short: "API",
    cli: "claude",
    namedOnly: true,
    claudeConfigDir: true,
    reserve: false,
    modes: ["acceptEdits", "auto", "default", "plan", "bypassPermissions", "dontAsk"],
    modelPlaceholder: "deepseek-flash",
    askEveryMs: 5 * 60_000,
    skill: false,
  },
};

/** Core's `providerInfoOf` (an unknown provider gets the same safe row: no executable, named only). */
export const providerInfoOf = (provider: string): ProviderInfo =>
  Object.prototype.hasOwnProperty.call(PROVIDERS, provider)
    ? PROVIDERS[provider as Provider]
    : { label: provider, cli: "none", namedOnly: true, claudeConfigDir: false, reserve: false, modes: null, modelPlaceholder: "", skill: false };

export const providerInfo = (a: Pick<Account, "provider">): ProviderInfo => providerInfoOf(providerOf(a));

/** What the owner calls the program behind a provider: "Claude Code", or the command itself (`agy`, `agent`); an unknown provider, its own name. */
export const cliName = (provider: Provider): string => {
  const { cli } = providerInfoOf(provider);
  return cli === "claude" ? "Claude Code" : cli === "none" ? provider : cli;
};
