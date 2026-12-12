import { expect, test } from "vitest";
import { providerOf as coreProviderOf } from "@aolangai/core";
import { providerOf } from "./provider.js";

test("providerOf matches core's rule", () => {
  for (const a of [{}, { provider: "claude" as const }, { provider: "antigravity" as const }]) expect(providerOf(a)).toBe(coreProviderOf(a));
});
