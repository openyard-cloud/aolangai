import { expect, test } from "vitest";
import { usedPct as coreUsedPct, type AccountStatus } from "@aolangai/core";
import { isStale, limitLine, quotaLevel, quotaRows, resetLabel, usedPct } from "./quota.js";

// Local wall-clock times so the tests hold in any time zone. 2026-11-16 is a Monday (Mon).
const at = (d: number, h: number, mi = 0) => new Date(2026, 10, d, h, mi).getTime();
const NOW = at(16, 13, 15);

test("quotaLevel: <70 ok, 70–89 warn, ≥90 danger", () => {
  expect([0, 69.9, 70, 89, 90, 100].map(quotaLevel)).toEqual(["ok", "ok", "warn", "warn", "danger", "danger"]);
});

test("resetLabel: today the time; within 7 days the weekday and time; further out the time and date", () => {
  expect(resetLabel(at(16, 18, 30), NOW)).toBe("18:30");
  expect(resetLabel(at(17, 1, 0), NOW)).toBe("Tue 01:00");
  expect(resetLabel(at(22, 8, 0), NOW)).toBe("Sun 08:00");
  expect(resetLabel(at(21, 8, 5), NOW)).toBe("Sat 08:05");
  expect(resetLabel(at(23, 8, 0), NOW)).toBe("08:00 23 Nov");
  expect(resetLabel(at(16, 9, 0), NOW)).toBe("09:00");
});

test("quotaRows: 5h, Week, then each model; a window past its reset time says it has reset", () => {
  const s: AccountStatus = {
    accountId: "p",
    fiveHour: { usedPct: 15, resetsAt: at(16, 18, 30) },
    sevenDay: { usedPct: 72, resetsAt: at(22, 8, 0) },
    models: [{ name: "Fable", usedPct: 95, resetsAt: at(16, 12, 0) }],
  };
  expect(quotaRows(s, NOW)).toEqual([
    { label: "5h", pct: 15, level: "ok", note: "reset 18:30" },
    { label: "Week", pct: 72, level: "warn", note: "reset Sun 08:00" },
    { label: "Fable", note: "has reset" },
  ]);
  expect(quotaRows({ accountId: "p", fiveHour: { usedPct: 3 } }, NOW)).toEqual([{ label: "5h", pct: 3, level: "ok", note: "" }]);
  expect(quotaRows({ accountId: "p" }, NOW)).toEqual([]);
});

test("limitLine: with model and time, without model, reset time unknown; the tooltip is the full message", () => {
  const msg = "You've hit your Fable limit · resets Nov 17 at 1am (Asia/Saigon).";
  expect(limitLine({ accountId: "p" })).toBeNull();
  expect(limitLine({ accountId: "p", limit: { message: msg, model: "Fable", until: at(17, 1), at: NOW } })).toEqual({ text: "Fable limited until 01:00 17 Nov", title: msg });
  expect(limitLine({ accountId: "p", limit: { message: "Out of 5-hour quota", until: at(16, 18, 30), at: NOW } })?.text).toBe("Limited until 18:30 16 Nov");
  expect(limitLine({ accountId: "p", limit: { message: "rate limit exceeded", at: NOW } })?.text).toBe("Limited (reset time unknown)");
});

test("isStale: no numbers yet, or older than 5 minutes", () => {
  expect(isStale({ accountId: "p" }, NOW)).toBe(true);
  expect(isStale({ accountId: "p", quotaAt: NOW - 5 * 60_000 }, NOW)).toBe(false);
  expect(isStale({ accountId: "p", quotaAt: NOW - 5 * 60_000 - 1 }, NOW)).toBe(true);
});

test("isStale: an account asked less often (Cursor, every 15 minutes) is old only 5 minutes after its ask; no value keeps 5 minutes", () => {
  const every = 15 * 60_000;
  expect(isStale({ accountId: "p", quotaAt: NOW - 20 * 60_000 }, NOW, every)).toBe(false);
  expect(isStale({ accountId: "p", quotaAt: NOW - 20 * 60_000 - 1 }, NOW, every)).toBe(true);
  expect(isStale({ accountId: "p" }, NOW, every)).toBe(true);
  expect(isStale({ accountId: "p", quotaAt: NOW - 5 * 60_000 - 1 }, NOW, undefined)).toBe(true);
  expect(isStale({ accountId: "p", quotaAt: NOW - 3 * 60_000 }, NOW, 60_000)).toBe(false); // a short ask interval never shortens it
});

test("usedPct: same result as core's usedPct (the renderer keeps its own copy)", () => {
  const samples: (AccountStatus | undefined)[] = [
    undefined,
    { accountId: "a" },
    { accountId: "a", fiveHour: { usedPct: 12 } },
    { accountId: "a", fiveHour: { usedPct: 12 }, sevenDay: { usedPct: 40 }, models: [{ name: "Fable", usedPct: 88 }] },
    { accountId: "a", models: [{ name: "Fable", usedPct: Number.NaN }] },
  ];
  for (const s of samples) expect(usedPct(s)).toBe(coreUsedPct(s));
  expect(usedPct(samples[3])).toBe(88);
});

test("quotaRows: a gateway window shows its dollars in the note, with the reset after a dot", () => {
  const s: AccountStatus = {
    accountId: "g",
    sevenDay: { usedPct: 25, resetsAt: at(22, 8, 0), spentUsd: 1, budgetUsd: 4 },
    models: [{ name: "Month", usedPct: 0.2, resetsAt: at(30, 8, 0), spentUsd: 0.0123, budgetUsd: 20 }],
  };
  expect(quotaRows(s, NOW)).toEqual([
    { label: "Week", pct: 25, level: "ok", note: "$1.00 / $4.00 · reset Sun 08:00" },
    { label: "Month", pct: 0.2, level: "ok", note: "$0.01 / $20.00 · reset 08:00 30 Nov" },
  ]);
  expect(quotaRows({ accountId: "g", sevenDay: { usedPct: 0, spentUsd: 0, budgetUsd: 4 } }, NOW)[0]!.note).toBe("$0.00 / $4.00");
});

test("quotaRows: a tiny spend shows as <$0.01, a spend that rounds to a cent as $0.01; a past reset still says has reset", () => {
  const row = (spentUsd: number, resetsAt?: number) => quotaRows({ accountId: "g", sevenDay: { usedPct: 1, spentUsd, budgetUsd: 4, ...(resetsAt !== undefined ? { resetsAt } : {}) } }, NOW)[0]!.note;
  expect(row(0.001)).toBe("<$0.01 / $4.00");
  expect(row(0.00499)).toBe("<$0.01 / $4.00");
  expect(row(0.005)).toBe("$0.01 / $4.00");
  expect(row(3.999)).toBe("$4.00 / $4.00");
  expect(row(1, NOW - 1)).toBe("has reset");
});
