// A stand-in for macOS /usr/bin/security, for tests. It keeps the "Keychain" in the JSON file FAKE_SECURITY_STORE
// (service -> key) and appends one JSON line per run to FAKE_SECURITY_LOG: { argv, stdin } (a test asserts where a key does and does not appear).
// Supported: find-generic-password -s S -a A -w (prints the key; exit 44 when missing), delete-generic-password -s S -a A,
// and `-i` (interactive: add-generic-password -U -s S -a A -w KEY read from stdin, KEY quoted like a shell word).
// FAKE_SECURITY_DELAY_MS makes it slow; FAKE_SECURITY_FAIL=1 makes every call exit 1 with a message that echoes its stdin.
import fs from "node:fs";

const argv = process.argv.slice(2);
const store = process.env.FAKE_SECURITY_STORE ?? "";
const read = (): Record<string, string> => {
  try {
    return JSON.parse(fs.readFileSync(store, "utf8")) as Record<string, string>;
  } catch {
    return {};
  }
};
const write = (m: Record<string, string>) => fs.writeFileSync(store, JSON.stringify(m));
const flag = (args: string[], name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

/** Words of one line, split on spaces; a double-quoted word may hold spaces and backslash escapes. */
function words(line: string): string[] {
  const out: string[] = [];
  let cur: string | undefined;
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (quoted) {
      if (c === "\\") cur += line[++i] ?? "";
      else if (c === '"') quoted = false;
      else cur += c;
    } else if (c === '"') {
      quoted = true;
      cur ??= "";
    } else if (c === " ") {
      if (cur !== undefined) out.push(cur);
      cur = undefined;
    } else cur = (cur ?? "") + c;
  }
  if (cur !== undefined) out.push(cur);
  return out;
}

function run(args: string[], stdin: string): number {
  const cmd = args[0];
  const service = flag(args, "-s") ?? "";
  if (process.env.FAKE_SECURITY_FAIL === "1") {
    process.stderr.write(`security: failed (${stdin})\n`);
    return 1;
  }
  if (cmd === "find-generic-password") {
    const m = read();
    if (!(service in m)) {
      process.stderr.write("security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.\n");
      return 44;
    }
    const key = m[service]!;
    // Like the real tool: a password with a byte outside printable ASCII is printed as hex.
    process.stdout.write(`${/^[\x20-\x7E]*$/.test(key) ? key : Buffer.from(key, "utf8").toString("hex")}\n`);
    return 0;
  }
  if (cmd === "delete-generic-password") {
    const m = read();
    if (!(service in m)) return 44;
    delete m[service];
    write(m);
    return 0;
  }
  if (cmd === "add-generic-password") {
    const m = read();
    m[service] = flag(args, "-w") ?? "";
    write(m);
    return 0;
  }
  return 2;
}

async function main(): Promise<void> {
  let stdin = "";
  if (argv[0] === "-i") {
    for await (const chunk of process.stdin) stdin += String(chunk);
  }
  if (process.env.FAKE_SECURITY_LOG) fs.appendFileSync(process.env.FAKE_SECURITY_LOG, JSON.stringify({ argv, stdin }) + "\n");
  if (process.env.FAKE_SECURITY_DELAY_MS) await new Promise((r) => setTimeout(r, Number(process.env.FAKE_SECURITY_DELAY_MS)));
  if (argv[0] === "-i") {
    let code = 0;
    for (const line of stdin.split("\n")) {
      if (line.trim() === "") continue;
      code = run(words(line), stdin) || code;
    }
    process.exit(code);
  }
  process.exit(run(argv, stdin));
}

void main();
