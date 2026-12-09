import { spawn } from "node:child_process";
import type { Account } from "../types.js";

/** The macOS tool that reads and writes the Keychain. */
export const SECURITY_PATH = "/usr/bin/security";
/** The account name of every Keychain item aolangai makes. */
export const KEYCHAIN_ACCOUNT = "aolangai";
/** `security` waits for nothing; a locked Keychain with a prompt must not hang a run or the app. */
export const KEYCHAIN_LIMIT_MS = 5_000;
/** `security` exits with this when the item does not exist. */
const NOT_FOUND = 44;

export interface KeychainOptions {
  /** The `security` executable; tests give a fake. */
  securityPath?: string;
  /** The limit for one call. Default 5 s. */
  timeoutMs?: number;
  /** The environment `security` runs in. Default this process's. */
  env?: NodeJS.ProcessEnv;
}

/** The Keychain service of an API gateway account's key. The key itself is never anywhere else (not in the database, argv, a log or a message). */
export const keychainService = (account: Pick<Account, "id">): string => `aolangai.key.${account.id}`;

interface Done {
  /** null: security did not start, was killed by the limit, or died. */
  code: number | null;
  stdout: string;
}

/**
 * Runs `security`. The text it prints on stderr is never kept (it may name the item or echo a command), and `stdin` is the
 * only way anything secret goes in. Never rejects.
 */
function runSecurity(args: string[], stdin: string | undefined, o: KeychainOptions): Promise<Done> {
  return new Promise((resolve) => {
    let stdout = "";
    let finished = false;
    const end = (code: number | null) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve({ code, stdout });
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(o.securityPath ?? SECURITY_PATH, args, { stdio: ["pipe", "pipe", "ignore"], ...(o.env ? { env: o.env } : {}) });
    } catch {
      return resolve({ code: null, stdout: "" });
    }
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      end(null);
    }, o.timeoutMs ?? KEYCHAIN_LIMIT_MS);
    child.stdout!.on("data", (d: Buffer) => (stdout += d.toString("utf8")));
    child.stdin!.on("error", () => undefined); // a security that exits early: its exit code says what happened
    child.on("error", () => end(null));
    child.on("close", (code) => end(code));
    child.stdin!.end(stdin);
  });
}

/** The key saved for `service`, or undefined when there is none (or the Keychain cannot be read in time). Never rejects. */
export async function readKey(service: string, o: KeychainOptions = {}): Promise<string | undefined> {
  const { code, stdout } = await runSecurity(["find-generic-password", "-s", service, "-a", KEYCHAIN_ACCOUNT, "-w"], undefined, o);
  if (code !== 0) return undefined;
  const key = stdout.endsWith("\n") ? stdout.slice(0, -1) : stdout;
  return key === "" ? undefined : key;
}

/** A word for `security -i`: in double quotes, with a backslash before a quote or a backslash. */
const quoted = (s: string): string => `"${s.replace(/[\\"]/g, "\\$&")}"`;

/** What saveKey says about a key with anything but printable ASCII (`security -w` prints such a password as hex, so it could not be read back). */
export const KEY_ASCII_ONLY = "The API key can only contain printable ASCII characters";

/** Whether `key` (already trimmed) is non-empty and only printable ASCII: the only keys `security -w` can print back unchanged. */
export const isPrintableAscii = (key: string): boolean => /^[\x20-\x7E]+$/.test(key);

/**
 * Saves (or replaces) the key of `service`; whitespace around the key is dropped. The command goes to the stdin of
 * `security -i`, so the key is never in an argument list another process could read. Only printable ASCII is accepted
 * (also keeps line breaks out of the interactive parser). Rejects with a fixed message: never the key, never security's own text.
 */
export async function saveKey(service: string, key: string, o: KeychainOptions = {}): Promise<void> {
  const failure = new Error("Could not save the key to the Keychain");
  key = key.trim();
  if (key === "" || /[\r\n\0]/.test(service)) throw failure;
  if (!isPrintableAscii(key)) throw new Error(KEY_ASCII_ONLY);
  const command = `add-generic-password -U -s ${quoted(service)} -a ${KEYCHAIN_ACCOUNT} -w ${quoted(key)}\n`;
  const { code } = await runSecurity(["-i"], command, o);
  if (code !== 0) throw failure;
}

/** Removes the item of `service`; it is fine that there is none. Rejects with a fixed message when security fails or is too slow. */
export async function deleteKey(service: string, o: KeychainOptions = {}): Promise<void> {
  const { code } = await runSecurity(["delete-generic-password", "-s", service, "-a", KEYCHAIN_ACCOUNT], undefined, o);
  if (code !== 0 && code !== NOT_FOUND) throw new Error("Could not remove the key from the Keychain");
}
