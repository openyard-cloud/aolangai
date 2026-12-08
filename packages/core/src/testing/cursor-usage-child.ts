// A host that reads Cursor usage and exits the moment the read settles, as the CLI does after a refusal:
// node --import tsx cursor-usage-child.ts <agent> <probe folder>. The fake agent is scripted by FAKE_AGENT_SCRIPT.
import { createCursorUsageFetcher } from "../status/cursor-usage.js";

const [agentPath, cwd] = process.argv.slice(2) as [string, string];
const fetch = createCursorUsageFetcher({ agentPath, cwd, timing: { quietMs: 150, typeByMs: 3000, keyGapMs: 100, doneQuietMs: 100, exitGapMs: 50, limitMs: 3000 } });
const account = { id: "u", name: "Cursor", accepting: false, allowedDirs: [], reservePct: 90, provider: "cursor" as const };
const outcome = await fetch(account, new AbortController().signal).then(
  () => "read",
  (e: Error) => `rejected: ${e.message}`,
);
process.stdout.write(outcome + "\n");
process.exit(0);
