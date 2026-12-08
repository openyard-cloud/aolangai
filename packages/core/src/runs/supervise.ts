import { spawn, type ChildProcess } from "node:child_process";
import type { ClaudeOutcome } from "./claude-run.js";
import type { StreamReader } from "./claude-stream.js";

/** What every worker run ends as, whichever CLI ran it. */
export type WorkerOutcome = ClaudeOutcome;
export type WorkerLabel = "claude" | "agy" | "agent";

export const KILL_GRACE_MS = 5_000;
/** After the process exits, wait this long for its stdout to close before reading on without it (a leaked child may hold it). */
export const CLOSE_GRACE_MS = 2_000;
const MAX_TIMER_MS = 2 ** 31 - 1;
const STDERR_KEEP = 4_000;
const STDERR_SHOWN = 500;

/** A run whose worker does not use the account's own login: its work is billed elsewhere. The advice is the worker's own. */
export function foreignLoginMessage(source: string, label: WorkerLabel = "claude"): string {
  const head = `The worker is not running with this account's login (apiKeySource: ${source}).`;
  if (label === "agent") return `${head} Remove CURSOR_API_KEY or GROK_BUILD_API_KEY from the environment the worker starts in, or log in with agent login.`;
  return `${head} Check apiKeyHelper or the env section of that account's settings.json.`;
}

export function timeoutMessage(timeoutMs: number): string {
  const minutes = Math.max(1, Math.ceil(timeoutMs / 60_000));
  return `Timed out after ${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
}

/** What a finished worker process said, as `decideOutcome` needs it. */
export interface OutcomeFacts {
  /** The process never ran (ENOENT, bad cwd). */
  spawnError?: string;
  /** The init line named a key source other than the account's login. */
  foreignKeySource?: string;
  /** What the result line said, if one arrived. */
  result?: Extract<WorkerOutcome, { kind: "done" | "limited" | "failed" }>;
  sessionId?: string;
  /** Why we stopped the process, if we did. */
  stopReason?: "timeout" | "abort" | "foreign-login";
  stderrTail: string;
  exit?: { code: number | null; signal: NodeJS.Signals | null };
  timeoutMs: number;
  /** Which CLI ran; names it in the texts. Default claude. */
  label?: WorkerLabel;
}

/**
 * The outcome of a run, by precedence: a process that never ran; a run on another login (whatever it printed was
 * billed elsewhere); a limit result already received (it is what matters for the account, even if a stop cut the run
 * short); a stop, unless a done result was already received; any other result; else stderr or how the process ended.
 */
export function decideOutcome(f: OutcomeFacts): WorkerOutcome {
  const { sessionId, result: res } = f;
  const label = f.label ?? "claude";
  if (f.spawnError !== undefined) return { kind: "failed", error: `Could not run the ${label} command: ${f.spawnError}` };
  if (f.foreignKeySource !== undefined) return { kind: "failed", error: foreignLoginMessage(f.foreignKeySource, label), sessionId };
  if (res?.kind === "limited") return res;
  if (f.stopReason && res?.kind !== "done") {
    return f.stopReason === "abort" ? { kind: "stopped", sessionId } : { kind: "failed", error: timeoutMessage(f.timeoutMs), sessionId };
  }
  if (res) return res;
  const tail = f.stderrTail.trim().slice(-STDERR_SHOWN);
  if (tail) return { kind: "failed", error: tail, sessionId };
  const how = f.exit?.code == null ? `was stopped by signal ${f.exit?.signal ?? "unknown"}` : `exited with code ${f.exit.code}`;
  return { kind: "failed", error: `${label} ${how} without returning a result`, sessionId };
}

function startTimer(onTimeout: () => void, ms: number): () => void {
  const t = setTimeout(onTimeout, ms);
  return () => clearTimeout(t);
}

const reason = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** What a run needs besides the process itself; `ClaudeRunRequest`, `AgyRunRequest` and `CursorRunRequest` all carry it. */
export interface SuperviseOptions {
  cwd: string;
  timeoutMs: number;
  signal?: AbortSignal;
  /** Called once with the process's pid (it leads its own process group) as soon as it exists. */
  onSpawn?(pid: number): void;
  /** How long after SIGTERM before SIGKILL. Default 5000; mainly for tests. */
  killGraceMs?: number;
  /** How long to wait for stdout to close after the process exits. Default 2000; mainly for tests. */
  closeGraceMs?: number;
  /**
   * Starts the run's timeout (`onTimeout` after `ms`) and returns how to cancel it. Default: setTimeout. Tests pass
   * their own so the time runs out when they choose, not while the process is still starting.
   */
  startTimeout?(onTimeout: () => void, ms: number): () => void;
}

export interface ProcessSpec {
  exe: string;
  args: string[];
  env: Record<string, string>;
  /** Written to stdin, which is then closed. */
  stdin: string;
  label: WorkerLabel;
}

/**
 * Spawns the process (no shell, its own process group, so a kill reaches whatever it started), feeds `reader` its stdout
 * lines, and settles with `decideOutcome`. Never rejects for a spawn failure; it is a `failed` outcome.
 */
export function superviseProcess(spec: ProcessSpec, reader: StreamReader, r: SuperviseOptions): Promise<WorkerOutcome> {
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn(spec.exe, spec.args, {
        cwd: r.cwd,
        env: spec.env,
        detached: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (e) {
      resolve({ kind: "failed", error: `Could not run the ${spec.label} command: ${reason(e)}` });
      return;
    }
    if (child.pid !== undefined) {
      try {
        r.onSpawn?.(child.pid);
      } catch {
        // bookkeeping only; the run goes on
      }
    }

    let stopReason: "timeout" | "abort" | "foreign-login" | undefined;
    let spawnError: string | undefined;
    let exit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    let stderrTail = "";
    let buffer = "";
    let settled = false;
    let cancelTimeout: (() => void) | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    let closeTimer: NodeJS.Timeout | undefined;

    const killGroup = (sig: NodeJS.Signals) => {
      try {
        if (child.pid) process.kill(-child.pid, sig);
        else child.kill(sig);
      } catch {
        try { child.kill(sig); } catch { /* already gone */ }
      }
    };

    const stop = (why: NonNullable<typeof stopReason>) => {
      if (stopReason || settled || exit) return;
      stopReason = why;
      killGroup("SIGTERM");
      killTimer = setTimeout(() => killGroup("SIGKILL"), r.killGraceMs ?? KILL_GRACE_MS);
    };
    const onAbort = () => stop("abort");

    function finish(): void {
      if (settled) return;
      settled = true;
      cancelTimeout?.();
      clearTimeout(killTimer);
      clearTimeout(closeTimer);
      r.signal?.removeEventListener("abort", onAbort);
      child.stdout?.removeAllListeners();
      child.stderr?.removeAllListeners();
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.removeAllListeners();
      child.on("error", () => {}); // a late error after we are done must not crash the process
      if (stopReason) killGroup("SIGKILL"); // stragglers of the group that ignored SIGTERM
      if (buffer && reader.foreignKeySource() === undefined) reader.feed(buffer);
      resolve(outcome());
    }

    function outcome(): WorkerOutcome {
      return decideOutcome({
        label: spec.label,
        spawnError,
        foreignKeySource: reader.foreignKeySource(),
        result: reader.result(),
        sessionId: reader.sessionId(),
        stopReason,
        stderrTail,
        exit,
        timeoutMs: r.timeoutMs,
      });
    }

    child.on("error", (e) => {
      // Before a pid exists this is a spawn failure (ENOENT, bad cwd); the process never ran.
      if (child.pid === undefined) {
        spawnError = reason(e);
        finish();
      }
    });
    child.on("exit", (code, signal) => {
      exit = { code, signal };
      clearTimeout(killTimer);
      closeTimer = setTimeout(finish, r.closeGraceMs ?? CLOSE_GRACE_MS);
    });
    child.on("close", () => finish());

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      buffer += chunk;
      let nl: number;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        // Once the init line showed another login, nothing after it is read (or shown as progress).
        if (reader.foreignKeySource() === undefined) reader.feed(buffer.slice(0, nl));
        buffer = buffer.slice(nl + 1);
      }
      if (reader.foreignKeySource() !== undefined) {
        buffer = "";
        stop("foreign-login");
      }
    });
    child.stdout?.on("error", () => {});
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-STDERR_KEEP);
    });
    child.stderr?.on("error", () => {});

    // The prompt goes to stdin, never argv; closing stdin is what tells the worker the prompt is complete.
    child.stdin?.on("error", () => {}); // EPIPE when it exits without reading it
    child.stdin?.end(spec.stdin, "utf8");

    cancelTimeout = (r.startTimeout ?? startTimer)(() => stop("timeout"), Math.min(Math.max(r.timeoutMs, 1), MAX_TIMER_MS));
    if (r.signal) {
      if (r.signal.aborted) stop("abort");
      else r.signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}
