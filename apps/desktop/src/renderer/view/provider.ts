import type { Account, Provider } from "@aolangai/core";

/**
 * An account's provider; an account saved before providers existed is Claude. Same rule as core's `providerOf`,
 * copied because the renderer must not import values from the core barrel (no-core-values.test.ts); provider.test.ts
 * keeps the two in step.
 */
export const providerOf = (a: Pick<Account, "provider">): Provider => a.provider ?? "claude";
