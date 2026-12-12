import { createRepos, findCaller, openDb, type Account, type Caller } from "@aolangai/core";
import { parseCli } from "./args.js";
import { installCommand } from "./commands/install.js";
import { runCommand } from "./commands/run.js";
import { statusCommand } from "./commands/status.js";
import { stopCommand } from "./commands/stop.js";
import { dbPath, ensureDir, stdio, type Io } from "./io.js";
import { PREFIX, USAGE } from "./output.js";

async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * TEST ONLY (AOLANGAI_TEST_CALLER): replaces the search for the calling Claude Code session, which a spawned test
 * process cannot get an injected function for. "none" is no caller; anything else is the caller as JSON.
 */
function callerFinder(env: NodeJS.ProcessEnv, accounts: () => Account[]): () => Caller | undefined {
  const forced = env.AOLANGAI_TEST_CALLER;
  if (forced === "none") return () => undefined;
  if (forced) return () => JSON.parse(forced) as Caller;
  return () => findCaller({ selfPid: process.pid, env, accounts: accounts() });
}

/** Things only a test gives (a spawned command always uses the defaults). */
export interface MainOptions {
  /** The `security` command that holds API gateway keys; default /usr/bin/security. Never read from the environment, so nothing outside the process can redirect where keys are read. */
  securityPath?: string;
}

/** Runs one command line; resolves with the exit code. */
export async function main(argv: string[], env: NodeJS.ProcessEnv = process.env, io: Io = stdio, opts: MainOptions = {}): Promise<number> {
  const cmd = parseCli(argv);
  if (cmd.cmd === "help") {
    io.out(USAGE);
    return 0;
  }
  if (cmd.cmd === "error") {
    io.err(`${PREFIX}${cmd.message}\n\n${USAGE}`);
    return 2;
  }
  if (cmd.cmd === "install") return installCommand(cmd, io, env); // needs no database

  const dbFile = dbPath(env);
  let db: ReturnType<typeof openDb> | undefined;
  try {
    ensureDir(dbFile);
    db = openDb(dbFile);
    const repos = createRepos(db);
    switch (cmd.cmd) {
      case "status":
        return statusCommand(repos, io, cmd.json);
      case "stop":
        return stopCommand(repos, io, cmd.target);
      case "run":
        return await runCommand(cmd, { repos, io, env, dbFile, findCaller: callerFinder(env, () => repos.accounts.list()), readStdin: readAllStdin, ...(opts.securityPath ? { securityPath: opts.securityPath } : {}) });
    }
    return 1; // unreachable: every command is handled above
  } catch (e) {
    io.err(`${PREFIX}Unexpected error: ${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  } finally {
    try {
      db?.close();
    } catch {
      // exiting anyway
    }
  }
}
