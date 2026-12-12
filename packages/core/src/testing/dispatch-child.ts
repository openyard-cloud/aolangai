// A dispatcher in its own process, for tests that kill it mid-run: node --import tsx dispatch-child.ts <db> <cwd> <claude> [<agent> <account name>]
import { openDb } from "../store/db.js";
import { createRepos } from "../store/repos.js";
import { processStart } from "../runs/control.js";
import { dispatch } from "../runs/dispatch.js";

// With an agent path and an account name the run is named (Cursor accounts take no other kind).
const [dbFile, cwd, claudePath, agentPath, account] = process.argv.slice(2) as [string, string, string, string | undefined, string | undefined];
const repos = createRepos(openDb(dbFile));
// A test helper: ps gets a generous timeout so a loaded machine does not leave the run without its start times.
const ps = { psTimeoutMs: 15_000 };
await dispatch(
  { repos, paths: { claude: claudePath, agent: agentPath }, env: {}, now: Date.now, pid: process.pid, pidStart: processStart(process.pid, ps) ?? "", ps },
  { prompt: "run of the child process", cwd, account },
);
