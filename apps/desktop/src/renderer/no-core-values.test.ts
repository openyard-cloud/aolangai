import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

// The window has no Node: a value imported from the core barrel drags node:os, sqlite and the agent SDK into the
// renderer bundle, and the page dies on load (a black window). Types are fine; values must be copied locally.
const RENDERER = path.dirname(fileURLToPath(import.meta.url));
const SHARED = path.join(RENDERER, "..", "shared");

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return sources(p);
    return /\.(ts|tsx)$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) && e.name !== "testing.ts" ? [p] : [];
  });
}

/** Import statements from @aolangai/core that bring in at least one value (not `import type`, not only `type X`). */
function valueImports(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/import\s+(type\s+)?\{([^}]*)\}\s+from\s+["']@aolangai\/core["']/g)) {
    if (m[1]) continue;
    const names = m[2]!.split(",").map((s) => s.trim()).filter(Boolean);
    if (names.some((n) => !n.startsWith("type "))) out.push(m[0]);
  }
  for (const m of text.matchAll(/import\s+(?!type\b)[^{;]*\bfrom\s+["']@aolangai\/core["']/g)) out.push(m[0]);
  return out;
}

test("renderer and shared code import only types from @aolangai/core", () => {
  const bad = [...sources(RENDERER), ...sources(SHARED)].flatMap((f) =>
    valueImports(fs.readFileSync(f, "utf8")).map((i) => `${path.relative(RENDERER, f)}: ${i}`),
  );
  expect(bad).toEqual([]);
});
