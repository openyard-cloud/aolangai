// A scripted stand-in for the `agy` executable, run by tests as a child process.
// FAKE_AGY_SCRIPT (JSON, see Script) says what to print, how long to wait and how to exit.
// FAKE_AGY_LOG (a file path) receives what the fake was started with: argv, env, stdin, cwd, pid.
// Like agy, a SIGTERM makes it print a result line {event:"result", result:{status:"ERROR", error:"interrupted"}} and exit 1.
// It imports only node: builtins so it runs with `node --experimental-strip-types`, no build step.
import fs from "node:fs";

interface Script {
  /** Stdout lines, in order: a string is printed as is, anything else as one JSON line. */
  lines?: unknown[];
  /** Wait this long before printing anything (after the log is written), e.g. a run that hangs. */
  sleepMs?: number;
  /** Printed before the delay (e.g. the init line of a run that then hangs). */
  early?: unknown[];
  /** Wait this long between reading stdin (and `sleepMs`, `early`) and printing `lines`. */
  delayMs?: number;
  exitCode?: number;
  /** Written to stderr before the first line. */
  stderr?: string;
  /** SIGTERM does nothing, so only SIGKILL ends it. */
  ignoreSigterm?: boolean;
}

function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    process.stdin.on("data", (c: Buffer) => chunks.push(c));
    process.stdin.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    process.stdin.on("error", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

function write(stream: NodeJS.WriteStream, text: string): Promise<void> {
  return new Promise((resolve) => stream.write(text, () => resolve()));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main(): Promise<void> {
  const script: Script = JSON.parse(process.env.FAKE_AGY_SCRIPT ?? "{}");
  if (script.ignoreSigterm) process.on("SIGTERM", () => {});
  else {
    process.on("SIGTERM", () => {
      process.stdout.write(JSON.stringify({ event: "result", result: { status: "ERROR", error: "interrupted", response: "" } }) + "\n", () => process.exit(1));
    });
  }
  const stdin = await readStdin();

  if (process.env.FAKE_AGY_LOG) {
    fs.writeFileSync(process.env.FAKE_AGY_LOG, JSON.stringify({ argv: process.argv.slice(2), env: process.env, stdin, cwd: process.cwd(), pid: process.pid }));
  }

  if (script.sleepMs) await sleep(script.sleepMs);
  if (script.stderr) await write(process.stderr, script.stderr);
  for (const line of script.early ?? []) await write(process.stdout, (typeof line === "string" ? line : JSON.stringify(line)) + "\n");
  if (script.delayMs) await sleep(script.delayMs);
  for (const line of script.lines ?? []) {
    await write(process.stdout, (typeof line === "string" ? line : JSON.stringify(line)) + "\n");
  }
  process.exit(script.exitCode ?? 0);
}

void main();
