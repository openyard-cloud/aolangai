// A scripted stand-in for the `agent` executable, run by tests as a child process.
// FAKE_AGENT_SCRIPT (JSON, see Script) says what to print, how long to wait and how to exit.
// FAKE_AGENT_LOG (a file path) receives what the fake was started with: argv, env, stdin, cwd, pid.
// Like the real agent, a SIGTERM makes it exit (code 1) without printing a result line.
// Started without -p (as under `script`, on a terminal) it plays the interactive screen (`screen`): the start text, then
// the /usage panel once "/usage" and Enter were typed, and exits on a second Ctrl-C. `agent status` prints `status`.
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
  /** The interactive screen (no -p). */
  screen?: Screen;
  /** What `agent status` prints (a string as is, anything else as JSON); exits with `exitCode`. */
  status?: unknown;
}

interface Screen {
  /** Printed at once, e.g. the start screen or "Press any key to log in...". */
  start?: string;
  /** Printed once "/usage" and then Enter were typed. */
  panel?: string;
  /** Wait this long after Enter before printing the panel. */
  panelDelayMs?: number;
  /** Ctrl-C, SIGHUP, SIGINT and SIGTERM do nothing: only SIGKILL ends it. */
  stuck?: boolean;
}

/** The interactive mode: raw keys from the terminal; the keys typed so far go to the log as `typed`. */
function interactive(screen: Screen, log: (typed: string) => void): void {
  if (screen.stuck) for (const s of ["SIGHUP", "SIGINT", "SIGTERM"] as const) process.on(s, () => {});
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  let typed = "";
  let panelShown = false;
  let ctrlC = 0;
  log(typed);
  if (screen.start) process.stdout.write(screen.start);
  process.stdin.on("data", (c: Buffer) => {
    const keys = c.toString("utf8");
    typed += keys;
    log(typed);
    if (!panelShown && /\/usage[\s\S]*\r/.test(typed)) {
      panelShown = true;
      setTimeout(() => process.stdout.write(screen.panel ?? ""), screen.panelDelayMs ?? 0);
    }
    for (const k of keys) {
      if (k !== "\x03" || screen.stuck) continue;
      if (++ctrlC === 1) process.stdout.write("\r\n  Press Ctrl+C again to exit\r\n");
      else process.exit(0);
    }
  });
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
  const script: Script = JSON.parse(process.env.FAKE_AGENT_SCRIPT ?? "{}");
  const argv = process.argv.slice(2);
  const logFile = process.env.FAKE_AGENT_LOG;
  if (argv[0] === "status") {
    if (logFile) fs.writeFileSync(logFile, JSON.stringify({ argv, env: process.env, cwd: process.cwd(), pid: process.pid }));
    await write(process.stdout, typeof script.status === "string" ? script.status : JSON.stringify(script.status ?? {}));
    process.exit(script.exitCode ?? 0);
  }
  if (!argv.includes("-p")) {
    // Rewritten on every key while the test may read it: written aside, then renamed, so a reader never sees half.
    const log = (typed: string) => {
      if (!logFile) return;
      fs.writeFileSync(`${logFile}.tmp`, JSON.stringify({ argv, env: process.env, cwd: process.cwd(), pid: process.pid, tty: process.stdin.isTTY === true, typed }));
      fs.renameSync(`${logFile}.tmp`, logFile);
    };
    return interactive(script.screen ?? {}, log);
  }
  if (script.ignoreSigterm) process.on("SIGTERM", () => {});
  else {
    process.on("SIGTERM", () => {
      process.exit(1);
    });
  }
  const stdin = await readStdin();

  if (process.env.FAKE_AGENT_LOG) {
    fs.writeFileSync(process.env.FAKE_AGENT_LOG, JSON.stringify({ argv: process.argv.slice(2), env: process.env, stdin, cwd: process.cwd(), pid: process.pid }));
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
