import { spawn } from "node:child_process";
import fs from "node:fs";
import { AGENT_NOT_LOGGED_IN, childEnv } from "../accounts/env.js";
import { CURSOR_KEY_VARS } from "../runs/cursor-run.js";
import type { Account } from "../types.js";
import { quotaFromCursorUsage, screenText } from "./quota.js";
import type { UsageFetch } from "./usage-fetcher.js";

/** How long one read of the panel may take, start to end. */
export const CURSOR_USAGE_LIMIT_MS = 30_000;
const COULD_NOT_READ = "Could not read Cursor usage";
/** After SIGTERM, how long before the groups get SIGKILL. */
const KILL_GRACE_MS = 1_000;
const OUTPUT_CAP = 2_000_000;
/**
 * What agent draws when it has no login; any key then opens the browser, so nothing is typed after it. Only this
 * prompt counts: the start screen's tips and the slash menu's skill descriptions are free text.
 */
const LOGIN_PROMPT = /press any key to log ?in/i;
/** The marker the shell prints (an OSC, invisible) with its pid, which becomes agent's pid, session and group. */
const PID_MARK = /\x1b\]9999;aolangai-pid=(\d+)\x07/;
/** Run by `script` on its terminal: say the pid, set the size agent draws for, become agent. `$0` is agent's path. */
const SHELL = `printf '\\033]9999;aolangai-pid=%s\\007' "$$"; stty cols 160 rows 50; exec "$0" --trust`;
/**
 * Starts `script` (`$2`) on SHELL (`$0`) for agent (`$1`). `script` refuses a socket as stdin (what node gives a child)
 * and takes a pipe, so `cat` hands the keys over through one.
 */
const OUTER = `cat | "$2" -q /dev/null /bin/sh -c "$0" "$1"`;

export interface CursorUsageTiming {
  /** The start screen is drawn once no output came for this long... */
  quietMs: number;
  /** ...or this long after the start, whichever is first: then `/usage` is typed. */
  typeByMs: number;
  /** Between `/usage` and Enter. */
  keyGapMs: number;
  /** Once the panel shows `% used` and `On-Demand`, wait for this much quiet before reading it. */
  doneQuietMs: number;
  /** Between Esc, Ctrl-C and Ctrl-C when closing, and before the kill. */
  exitGapMs: number;
  /** The whole read. */
  limitMs: number;
}

const TIMING: CursorUsageTiming = { quietMs: 1_500, typeByMs: 8_000, keyGapMs: 1_000, doneQuietMs: 500, exitGapMs: 300, limitMs: CURSOR_USAGE_LIMIT_MS };

export interface CursorUsageFetcherOptions {
  /** The installed `agent` (Cursor CLI). */
  agentPath: string;
  /** An empty folder the app owns; never a project folder (agent is started there with --trust). */
  cwd: string;
  /** macOS `script`, which gives agent a terminal. */
  scriptPath?: string;
  /** Shorter waits in tests. */
  timing?: Partial<CursorUsageTiming>;
}

/** `childEnv` without CLAUDE_CONFIG_DIR and the Cursor key variables: agent uses its own login. */
export function cursorProbeEnv(base: NodeJS.ProcessEnv, account: Pick<Account, "configDir">): Record<string, string> {
  const env = childEnv(base, account);
  for (const k of CURSOR_KEY_VARS) delete env[k];
  return env;
}

/**
 * Reads Cursor's usage from agent's interactive `/usage` panel, the only place it is shown: agent runs on a terminal
 * given by `script` (`script -q /dev/null sh -c '…; exec agent --trust'`, in a group of its own) in the app's probe
 * folder. Once the start screen is drawn, `/usage` and Enter are typed; once the panel is there, Esc, Ctrl-C, Ctrl-C
 * close agent, then both process groups (the one script runs in, and agent's own: script gives agent a session of its
 * own) are killed. Resolves with the panel's screen text (`quotaFromCursorUsage` reads it). No prompt reaches a model
 * and nothing here reads a token. Rejects with `Could not read Cursor usage` when no readable panel came in time, with
 * AGENT_NOT_LOGGED_IN when agent asks for a login (no key is typed then: a key would open the browser), and as
 * cancelled on `signal`.
 */
export function createCursorUsageFetcher(o: CursorUsageFetcherOptions): UsageFetch {
  const t = { ...TIMING, ...o.timing };
  return (account, signal) =>
    new Promise((resolve, reject) => {
      const cancelled = () => new Error("The quota check was cancelled");
      if (signal.aborted) return reject(cancelled());
      fs.mkdirSync(o.cwd, { recursive: true });
      const child = spawn("/bin/sh", ["-c", OUTER, SHELL, o.agentPath, o.scriptPath ?? "/usr/bin/script"], {
        cwd: o.cwd,
        env: cursorProbeEnv(process.env, account),
        detached: true,
        stdio: ["pipe", "pipe", "ignore"],
      });

      let raw = "";
      let agentPid: number | undefined;
      let typedAt: number | undefined; // where the output stood when /usage was typed
      let settled = false;
      let exited = false;
      const timers = new Set<NodeJS.Timeout>();
      const later = (ms: number, f: () => void) => {
        const timer = setTimeout(() => (timers.delete(timer), f()), ms);
        timers.add(timer);
        return timer;
      };
      let quiet: NodeJS.Timeout | undefined;
      const restartQuiet = (ms: number, f: () => void) => {
        if (quiet) (clearTimeout(quiet), timers.delete(quiet));
        quiet = later(ms, f);
      };
      const type = (keys: string) => {
        if (exited) return;
        try {
          child.stdin.write(keys);
        } catch {
          // gone already
        }
      };
      const killGroups = (sig: NodeJS.Signals) => {
        for (const pid of [exited ? undefined : child.pid, agentPid]) {
          if (!pid) continue;
          try {
            process.kill(-pid, sig);
          } catch {
            // gone already
          }
        }
      };
      // The answer comes before agent is closed: a host that exits right after it (the CLI after a refusal) takes both
      // groups with it. Removed once the close sequence has ended in SIGKILL.
      const onHostExit = () => killGroups("SIGKILL");
      process.once("exit", onHostExit);
      // Settles once; then closes agent: politely after a read (Esc, Ctrl-C twice), else (no login, abort) at once.
      const finish = (result: { text: string } | Error, polite: boolean) => {
        if (settled) return;
        settled = true;
        for (const timer of timers) clearTimeout(timer);
        timers.clear();
        signal.removeEventListener("abort", onAbort);
        if (result instanceof Error) reject(result);
        else resolve(result.text);
        // The close timers do not keep the host alive: if it ends first, onHostExit kills both groups.
        const after = (ms: number, f: () => void) => setTimeout(f, ms).unref();
        const kill = () => {
          child.stdin.end(); // lets `cat` go
          killGroups("SIGTERM");
          after(KILL_GRACE_MS, () => {
            killGroups("SIGKILL");
            process.removeListener("exit", onHostExit);
          });
        };
        if (!polite) return kill();
        type("\x1b");
        after(t.exitGapMs, () => type("\x03"));
        after(2 * t.exitGapMs, () => type("\x03"));
        after(3 * t.exitGapMs + KILL_GRACE_MS, kill);
      };
      const onAbort = () => finish(cancelled(), false);

      const typeUsage = () => {
        if (settled || typedAt !== undefined) return;
        typedAt = raw.length;
        type("/usage");
        later(t.keyGapMs, () => type("\r"));
      };
      const read = () => {
        const text = screenText(raw.slice(typedAt));
        finish(quotaFromCursorUsage(text) ? { text } : new Error(COULD_NOT_READ), true);
      };

      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (c: string) => {
        if (settled) return;
        if (raw.length < OUTPUT_CAP) raw += c;
        // The shell prints the marker before agent starts: only the first bytes are searched, so agent's own (untrusted)
        // output cannot name another pid.
        if (agentPid === undefined && typedAt === undefined) {
          const pid = Number(PID_MARK.exec(raw.slice(0, 256))?.[1]);
          agentPid = Number.isSafeInteger(pid) && pid > 1 ? pid : undefined;
        }
        if (typedAt === undefined) {
          const drawn = screenText(raw);
          if (LOGIN_PROMPT.test(drawn)) return finish(new Error(AGENT_NOT_LOGGED_IN), false);
          // Quiet counts only once agent drew something: keys typed before it switched the terminal to raw mode
          // would be changed by the terminal (Enter becomes a line feed).
          if (drawn.trim()) restartQuiet(t.quietMs, typeUsage);
          return;
        }
        const panel = screenText(raw.slice(typedAt));
        if (LOGIN_PROMPT.test(panel)) return finish(new Error(AGENT_NOT_LOGGED_IN), false);
        if (panel.includes("% used") && panel.includes("On-Demand")) restartQuiet(t.doneQuietMs, read);
      });
      child.stdout.on("error", () => {});
      child.stdin.on("error", () => {});
      child.on("error", (e) => {
        exited = true;
        finish(e, false);
      });
      child.on("close", () => {
        exited = true;
        // agent ended (or never started) before a panel was read
        if (!settled && typedAt !== undefined && raw.length > typedAt) return read();
        finish(new Error(COULD_NOT_READ), false);
      });
      later(t.typeByMs, typeUsage);
      // At the limit a panel that shows `% used` but never got its On-Demand line is still tried; `read` rejects when it is not one.
      later(t.limitMs, () => (typedAt !== undefined && screenText(raw.slice(typedAt)).includes("% used") ? read() : finish(new Error(COULD_NOT_READ), false)));
      signal.addEventListener("abort", onAbort, { once: true });
    });
}
