import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface FakeSecurity {
  /** The shim's path (`<dir>/security`), usable as `securityPath`. */
  securityPath: string;
  /** The JSON file the fake keeps its "Keychain" in (service -> key); set FAKE_SECURITY_STORE to it. */
  store: string;
  /** One JSON line per run: { argv, stdin }; set FAKE_SECURITY_LOG to it. */
  log: string;
  /** The environment a test gives the process that starts the shim. */
  env: { FAKE_SECURITY_STORE: string; FAKE_SECURITY_LOG: string };
  /** What the fake holds now. */
  keys(): Record<string, string>;
  /** Everything the fake was started with, in order. */
  calls(): { argv: string[]; stdin: string }[];
  cleanup(): void;
}

/** Writes an executable `security` shim (it runs fake-security-bin with the node that runs the tests) and its empty store and log. */
export function installFakeSecurity(): FakeSecurity {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const ts = path.join(here, "fake-security-bin.ts");
  const bin = fs.existsSync(ts) ? ts : path.join(here, "fake-security-bin.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fake-security-"));
  const securityPath = path.join(dir, "security");
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  fs.writeFileSync(securityPath, `#!/bin/sh\nexec ${q(process.execPath)} --experimental-strip-types --no-warnings ${q(bin)} "$@"\n`, { mode: 0o755 });
  const store = path.join(dir, "store.json");
  const log = path.join(dir, "log.jsonl");
  fs.writeFileSync(store, "{}");
  fs.writeFileSync(log, "");
  return {
    securityPath,
    store,
    log,
    env: { FAKE_SECURITY_STORE: store, FAKE_SECURITY_LOG: log },
    keys: () => JSON.parse(fs.readFileSync(store, "utf8")) as Record<string, string>,
    calls: () =>
      fs
        .readFileSync(log, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { argv: string[]; stdin: string }),
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}
