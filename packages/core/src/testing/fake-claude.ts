import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface FakeClaude {
  /** Directory holding an executable `claude`; put it first on PATH. */
  dir: string;
  /** The shim's path (`<dir>/claude`), usable as `claudePath`. */
  claudePath: string;
  /** The `agy` shim's path (`<dir>/agy`), run by fake-agy-bin, usable as `agyPath`. */
  agyPath: string;
  /** The `agent` shim's path (`<dir>/agent`), run by fake-agent-bin, usable as `agentPath`. */
  agentPath: string;
  cleanup(): void;
}

/**
 * Writes executable `claude`, `agy` and `agent` shims into a temp dir. The shims run fake-claude-bin, fake-agy-bin and fake-agent-bin with the node that runs
 * the tests, stripping TypeScript types on the fly (`--experimental-strip-types`), so there is no build step.
 */
export function installFakeClaude(): FakeClaude {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const ts = path.join(here, "fake-claude-bin.ts");
  const bin = fs.existsSync(ts) ? ts : path.join(here, "fake-claude-bin.js");
  const agyTs = path.join(here, "fake-agy-bin.ts");
  const agyBin = fs.existsSync(agyTs) ? agyTs : path.join(here, "fake-agy-bin.js");
  const agentTs = path.join(here, "fake-agent-bin.ts");
  const agentBin = fs.existsSync(agentTs) ? agentTs : path.join(here, "fake-agent-bin.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fake-claude-"));
  const claudePath = path.join(dir, "claude");
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  fs.writeFileSync(claudePath, `#!/bin/sh\nexec ${q(process.execPath)} --experimental-strip-types --no-warnings ${q(bin)} "$@"\n`, { mode: 0o755 });
  const agyPath = path.join(dir, "agy");
  fs.writeFileSync(agyPath, `#!/bin/sh\nexec ${q(process.execPath)} --experimental-strip-types --no-warnings ${q(agyBin)} "$@"\n`, { mode: 0o755 });
  const agentPath = path.join(dir, "agent");
  fs.writeFileSync(agentPath, `#!/bin/sh\nexec ${q(process.execPath)} --experimental-strip-types --no-warnings ${q(agentBin)} "$@"\n`, { mode: 0o755 });
  return { dir, claudePath, agyPath, agentPath, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
