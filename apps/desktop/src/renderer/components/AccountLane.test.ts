import { expect, test } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Run } from "@aolangai/core";
import type { AppState } from "../../shared/api.js";
import { account, appState, run, status } from "../testing.js";
import type { OpenSession } from "../../shared/api.js";
import { lanes } from "../view/runs.js";
import { AccountLane } from "./AccountLane.js";

const at = (h: number, m = 0) => new Date(2026, 10, 17, h, m).getTime();
const NOW = at(12, 0);

function html(s: Partial<AppState>, steps: Record<number, string | undefined> = {}, callerLabel?: (r: Run) => string | undefined): string {
  const lane = lanes(appState(s))[0]!;
  return renderToStaticMarkup(
    createElement(AccountLane, {
      lane, now: NOW, steps, callerLabel,
      onToggleAccepting: () => {}, onLogin: () => {}, onOpenTerminal: () => {}, onOpenRun: () => {}, onFocusSession: () => {}, onHideRun: () => {}, onClearFinished: () => {},
    }),
  );
}

test("account accepting work: name, model, the 'Accepting work' label, switch on", () => {
  const h = html({ accounts: [account({ name: "Claude B", model: "fable" })] });
  expect(h).toContain("Claude B");
  expect(h).toContain("fable");
  expect(h).toContain(">Accepting work<");
  expect(h).toMatch(/<input[^>]*type="checkbox"[^>]*checked/);
  expect(h).not.toContain("Watch only");
});

test("account not accepting work shows 'Watch only', switch off", () => {
  const h = html({ accounts: [account({ accepting: false })] });
  expect(h).toContain(">Watch only<");
  expect(h).not.toMatch(/<input[^>]*checked/);
});

test("the 'Allowed folders' line appears only with a restriction, lists every folder, has a tooltip", () => {
  expect(html({ accounts: [account()] })).not.toContain("Allowed folders");
  const h = html({ accounts: [account({ allowedDirs: ["~/Projects/app", "/srv/a"] })] });
  expect(h).toContain("Allowed folders: ~/Projects/app, /srv/a");
  expect(h).toContain('title="~/Projects/app, /srv/a"');
});

test("running run: title, folder, time, newest step; finished run: status", () => {
  const h = html(
    {
      accounts: [account()],
      runs: [
        run({ id: 14, label: "add login test", cwd: "/Users/x/aolangai-thu", status: "running", createdAt: NOW - 3 * 60_000 }),
        run({ id: 13, prompt: "read hello.txt", status: "done", createdAt: NOW - 600_000, finishedAt: NOW - 560_000 }),
        run({ id: 12, prompt: "migrate", status: "done", denials: ["Bash(x)"], createdAt: NOW - 700_000, finishedAt: NOW - 650_000 }),
      ],
    },
    { 14: "editing login.test.ts" },
  );
  expect(h).toContain("#14");
  expect(h).toContain("add login test");
  expect(h).toContain("aolangai-thu");
  expect(h).toContain("3 min");
  expect(h).toContain("editing login.test.ts");
  expect(h).toContain("#13");
  expect(h).toContain("40 s");
  expect(h).toContain(">done<");
  expect(h).toContain("done · permission denied");
  expect(h).not.toContain("No recent runs");
});

test("a lane with no runs", () => {
  expect(html({ accounts: [account()] })).toContain("No recent runs");
});

/** The greatest number of <button> elements open at once in `h`: 1 means no button sits inside another. */
function buttonDepth(h: string): number {
  let depth = 0;
  let max = 0;
  for (const m of h.matchAll(/<(\/?)button[\s>]/g)) {
    depth += m[1] === "/" ? -1 : 1;
    max = Math.max(max, depth);
  }
  return max;
}

const hideButton = (id: number) => `<button type="button" class="run-hide" aria-label="Hide run #${id}" title="Hide this run from the lane">×</button>`;
const CLEAR = '<button type="button" class="small" title="Hide every finished run of this account from the lane">Clear finished</button>';

test("a finished run row has a hide button named after the run; a running row has none", () => {
  const h = html({
    accounts: [account()],
    runs: [run({ id: 14, status: "running", createdAt: NOW - 60_000 }), run({ id: 13, status: "failed", createdAt: NOW - 600_000, finishedAt: NOW - 560_000 })],
  });
  expect(h).toContain(hideButton(13));
  expect(h).not.toContain("Hide run #14");
  expect(h.match(/class="run-hide"/g)).toHaveLength(1);
});

test("no button is nested inside another button", () => {
  const h = html(
    {
      accounts: [account()],
      runs: [run({ id: 14, status: "running", createdAt: NOW - 60_000 }), run({ id: 13, status: "done", createdAt: NOW - 600_000, finishedAt: NOW - 560_000 })],
      sessions: [{ pid: 1, kind: "Terminal", accountId: "a1", cwd: "/Users/x/p", tty: "ttys001", startedAt: NOW }],
    },
    {},
    () => "Personal · notes",
  );
  expect(buttonDepth("<button>a</button><div><button>b</button></div>")).toBe(1);
  expect(buttonDepth("<button>a<button>b</button></button>")).toBe(2);
  expect(h).toContain("run-hide");
  expect(buttonDepth(h)).toBe(1);
});

test("Clear finished shows only when the lane has a visible finished run", () => {
  const finished = run({ id: 13, status: "done", createdAt: NOW - 600_000, finishedAt: NOW - 560_000 });
  expect(html({ accounts: [account()], runs: [finished] })).toContain(CLEAR);
  expect(html({ accounts: [account()] })).not.toContain("Clear finished");
  expect(html({ accounts: [account()], runs: [run({ id: 14, status: "running", createdAt: NOW })] })).not.toContain("Clear finished");
  const allHidden = html({ accounts: [account()], runs: [{ ...finished, hiddenAt: NOW }] });
  expect(allHidden).not.toContain("Clear finished");
  expect(allHidden).toContain("No recent runs");
});

test("not logged in: has a Log in button; Claude Code not installed; connection error", () => {
  const conn = (state: "not-logged-in" | "not-installed" | "error", detail?: string) =>
    html({ accounts: [account()], statuses: [status({ connection: { state, detail, checkedAt: NOW } })] });
  const a = conn("not-logged-in");
  expect(a).toContain("Not logged in");
  expect(a).toContain(">Log in<");
  const b = conn("not-installed");
  expect(b).toContain("Claude Code not installed");
  expect(b).not.toContain(">Log in<");
  expect(conn("error", "spawn EACCES")).toContain("spawn EACCES");
  const ok = html({ accounts: [account()], statuses: [status({ connection: { state: "connected", checkedAt: NOW } })] });
  expect(ok).not.toContain("Not logged in");
  expect(ok).not.toContain(">Log in<");
});

test("no plan: says the account cannot use its Claude plan, with Claude's text as the tooltip", () => {
  const h = html({ accounts: [account()], statuses: [status({ connection: { state: "no-plan", detail: "Claude Code can't use your Claude subscription", checkedAt: NOW } })] });
  expect(h).toContain("Cannot use its Claude plan (payment past due or plan ended?)");
  expect(h).toContain('title="Claude Code can&#x27;t use your Claude subscription"');
  expect(h).not.toContain(">Log in<");
});

test("a Gemini lane never warns about the reserve", () => {
  const h = html({ accounts: [account({ provider: "antigravity", reservePct: 70 })], statuses: [status({ sevenDay: { usedPct: 99 }, quotaAt: NOW })] });
  expect(h).not.toContain("over the reserve");
});

test("over the reserve, and could not get quota", () => {
  const over = html({ accounts: [account({ reservePct: 70 })], statuses: [status({ sevenDay: { usedPct: 72 }, quotaAt: NOW })] });
  expect(over).toContain("used 72%, over the reserve of 70%");
  const under = html({ accounts: [account({ reservePct: 90 })], statuses: [status({ sevenDay: { usedPct: 72 }, quotaAt: NOW })] });
  expect(under).not.toContain("over the reserve");
  const poll = html({ accounts: [account()], statuses: [status({ pollError: "ENOENT" })] });
  expect(poll).toContain("could not get quota");
  expect(poll).toContain('title="ENOENT"');
});

test("a connection error text containing <b> shows as text, not as a tag", () => {
  const h = html({ accounts: [account()], statuses: [status({ connection: { state: "error", detail: "<b>broken</b>", checkedAt: NOW } })] });
  expect(h).not.toContain("<b>broken</b>");
  expect(h).toContain("&lt;b&gt;broken&lt;/b&gt;");
});

test("a label, prompt or step containing HTML is text too", () => {
  const h = html(
    { accounts: [account()], runs: [run({ id: 3, label: "<img src=x onerror=alert(1)>", status: "running", createdAt: NOW })] },
    { 3: "<script>x</script>" },
  );
  expect(h).not.toContain("<img");
  expect(h).not.toContain("<script>");
  expect(h).toContain("&lt;script&gt;");
});

test("every lane has an Open Terminal button before the switch, whether accepting work or watch only", () => {
  const button = '<button type="button" class="small" title="Open Terminal and run Claude Code on this account">Open Terminal</button>';
  for (const accepting of [true, false]) {
    const h = html({ accounts: [account({ accepting })] });
    expect(h).toContain(button);
    expect(h.indexOf(button)).toBeLessThan(h.indexOf('<label class="switch"'));
  }
});

test("open sessions: an 'Open now' line and one row per session, only when the lane has sessions", () => {
  const term = (pid: number): OpenSession => ({ pid, kind: "Terminal", accountId: "a1", cwd: "/Users/x/p", tty: `ttys00${pid}`, startedAt: NOW });
  const h = html({ accounts: [account()], sessions: [term(1), term(2)] });
  expect(h).toContain("Open now: 2 Terminal");
  expect(h).toContain('class="lane-note sessions"');
  expect(h).not.toContain("Terminal · /Users/x/p");
  expect(h.match(/class="session-row"/g)).toHaveLength(2);
  expect(h.match(/>Switch to</g)).toHaveLength(2);
  const none = html({ accounts: [account()] });
  expect(none).not.toContain("Open now");
  expect(none).not.toContain("session-row");
});

test("a session opened the day before shows the date, relative to the lane's now", () => {
  const old: OpenSession = { pid: 3, kind: "Terminal", accountId: "a1", cwd: "/Users/x/p", tty: "ttys003", startedAt: at(9, 5) - 24 * 3600_000 };
  expect(html({ accounts: [account()], sessions: [old] })).toContain("since 09:05 16 Nov");
});

test("a run row says which session asked for it, as text; none when the caller is not known", () => {
  const runs = [run({ id: 5, status: "done", createdAt: NOW - 60_000, finishedAt: NOW })];
  const h = html({ accounts: [account()], runs }, {}, () => "Personal · notes");
  expect(h).toContain('<span class="run-from">from Personal · notes</span>');
  expect(html({ accounts: [account()], runs }, {}, () => undefined)).not.toContain("run-from");
  expect(html({ accounts: [account()], runs })).not.toContain("run-from");
  const tag = html({ accounts: [account()], runs }, {}, () => "<b>x</b>");
  expect(tag).not.toContain("<b>x</b>");
  expect(tag).toContain("from &lt;b&gt;x&lt;/b&gt;");
});

test("a Gemini lane shows Gemini beside the model, and its Open Terminal tooltip names agy", () => {
  const h = html({ accounts: [account({ name: "G", provider: "antigravity", model: "gemini-4-hydrogen-high" })] });
  expect(h).toMatch(/<span class="lane-provider">Gemini<\/span>/);
  expect(h).toContain("gemini-4-hydrogen-high");
  expect(h).toContain('title="Open Terminal and run agy on this account"');
  expect(h).not.toContain("run Claude Code on this account");
});

test("a Claude lane has no provider tag and keeps its Claude Code tooltip", () => {
  const h = html({ accounts: [account({ model: "fable" })] });
  expect(h).not.toContain("lane-provider");
  expect(h).toContain('title="Open Terminal and run Claude Code on this account"');
});

test("a Gemini lane whose agy is missing says agy not installed", () => {
  const h = html({ accounts: [account({ provider: "antigravity" })], statuses: [status({ connection: { state: "not-installed", detail: "x", checkedAt: NOW } })] });
  expect(h).toContain("agy not installed");
  expect(h).not.toContain("Claude Code not installed");
});

test("a Cursor lane: Cursor tag, the Included, Auto and API rows, and the agent tooltip", () => {
  const h = html({
    accounts: [account({ name: "C", provider: "cursor" })],
    statuses: [status({ models: [{ name: "Included", usedPct: 41 }, { name: "Auto", usedPct: 12 }, { name: "API", usedPct: 3 }], quotaAt: NOW })],
  });
  expect(h).toMatch(/<span class="lane-provider">Cursor<\/span>/);
  for (const row of ["Included", "Auto", "API"]) expect(h).toContain(`<span class="quota-label">${row}</span>`);
  expect(h).toContain('title="Open Terminal and run agent on this account"');
  expect(h).not.toContain("over the reserve");
  expect(h).not.toContain("On-demand billing is on");
});

test("a Cursor lane warns when on-demand billing is on, and only then", () => {
  const cursor = [account({ name: "C", provider: "cursor" })];
  const on = html({ accounts: cursor, statuses: [status({ models: [{ name: "Included", usedPct: 41 }], onDemand: true, quotaAt: NOW })] });
  expect(on).toMatch(/<div class="lane-note warn">On-demand billing is on<\/div>/);
  const off = html({ accounts: cursor, statuses: [status({ models: [{ name: "Included", usedPct: 41 }], onDemand: false, quotaAt: NOW })] });
  expect(off).not.toContain("On-demand billing");
  // a Claude account never shows it
  expect(html({ accounts: [account()], statuses: [status({ onDemand: true })] })).not.toContain("On-demand billing");
});

test("a Cursor lane whose agent is missing says agent not installed", () => {
  const h = html({ accounts: [account({ provider: "cursor" })], statuses: [status({ connection: { state: "not-installed", detail: "x", checkedAt: NOW } })] });
  expect(h).toContain("agent not installed");
  expect(h).not.toContain("Claude Code not installed");
});

test("an API gateway lane: API tag, Week and Month dollar rows, the claude tooltip, no Log in button", () => {
  const h = html({
    accounts: [account({ name: "G", provider: "gateway", model: "deepseek-flash" })],
    statuses: [status({ sevenDay: { usedPct: 25, spentUsd: 1, budgetUsd: 4, resetsAt: at(15, 8) }, models: [{ name: "Month", usedPct: 5, spentUsd: 1, budgetUsd: 20 }], quotaAt: NOW, connection: { state: "connected", checkedAt: NOW } })],
  });
  expect(h).toMatch(/<span class="lane-provider">API<\/span>/);
  expect(h).toContain("deepseek-flash");
  for (const row of ["Week", "Month"]) expect(h).toContain(`<span class="quota-label">${row}</span>`);
  expect(h).toContain("$1.00 / $4.00 · reset");
  expect(h).toContain("$1.00 / $20.00");
  expect(h).toContain('title="Open Terminal and run Claude Code on this account"');
  expect(h).not.toContain("Log in");
  expect(h).not.toContain("Not logged in");
});

test("an API gateway lane without a saved key (not logged in) says so and where to add it, without a Log in button", () => {
  const stored = html({ accounts: [account({ provider: "gateway" })], statuses: [status({ connection: { state: "not-logged-in", detail: "No API key saved for this account", checkedAt: NOW } })] });
  expect(stored).toContain('<div class="lane-note warn">No API key saved for this account. Edit the account to add it</div>');
  const bare = html({ accounts: [account({ provider: "gateway" })], statuses: [status({ connection: { state: "not-logged-in", checkedAt: NOW } })] });
  expect(bare).toContain("No API key saved for this account. Edit the account to add it");
  for (const h of [stored, bare]) {
    expect(h).not.toContain("Log in");
    expect(h).not.toContain("Not logged in");
  }
});

test("an API gateway lane whose key is missing or refused shows what the check said", () => {
  const h = html({ accounts: [account({ provider: "gateway" })], statuses: [status({ connection: { state: "error", detail: "No API key saved for this account", checkedAt: NOW } })] });
  expect(h).toContain("No API key saved for this account");
});
