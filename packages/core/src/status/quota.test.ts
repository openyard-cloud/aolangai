import { describe, test, expect } from "vitest";
import fs from "node:fs";
import { parseLimitMessage, quotaFromAgyUsage, quotaFromCursorUsage, quotaFromKeyInfo, quotaFromUsageResponse, screenText } from "./quota.js";

// Trimmed from a real response (a team account).
const RESPONSE = {
  subscription_type: "team",
  rate_limits_available: true,
  rate_limits: {
    five_hour: { utilization: 0, resets_at: "2026-11-16T12:00:00.289442+00:00", limit_dollars: null },
    seven_day: { utilization: 2, resets_at: "2026-11-22T18:00:00.289462+00:00" },
    seven_day_opus: null,
    model_scoped: [{ display_name: "Fable", utilization: 0, resets_at: "2026-11-22T18:00:00+00:00" }],
  },
};
const withLimits = (rate_limits: Record<string, unknown>) => ({ ...RESPONSE, rate_limits: { ...RESPONSE.rate_limits, ...rate_limits } });

describe("quotaFromUsageResponse", () => {
  test("reads the 5-hour, weekly and per-model windows", () => {
    expect(quotaFromUsageResponse(RESPONSE)).toEqual({
      fiveHour: { usedPct: 0, resetsAt: Date.parse("2026-11-16T12:00:00.289Z") },
      sevenDay: { usedPct: 2, resetsAt: Date.parse("2026-11-22T18:00:00.289Z") },
      models: [{ name: "Fable", usedPct: 0, resetsAt: Date.parse("2026-11-22T18:00:00Z") }],
    });
  });

  test("a full window blocks the account until it resets", () => {
    expect(quotaFromUsageResponse(withLimits({ five_hour: { utilization: 100, resets_at: "2026-11-16T12:00:00Z" } }))?.blocked).toEqual({
      message: "Out of 5-hour quota",
      until: Date.parse("2026-11-16T12:00:00Z"),
    });
    expect(quotaFromUsageResponse(withLimits({ seven_day: { utilization: 100, resets_at: "2026-11-22T18:00:00Z" } }))?.blocked?.message).toBe("Out of weekly quota");
    expect(
      quotaFromUsageResponse(withLimits({ model_scoped: [{ display_name: "Fable", utilization: 100, resets_at: "2026-11-22T18:00:00Z" }] }))?.blocked,
    ).toEqual({ message: "Out of weekly quota for Fable", model: "Fable", until: Date.parse("2026-11-22T18:00:00Z") });
  });

  test("no plan limits means no snapshot", () => {
    expect(quotaFromUsageResponse({ ...RESPONSE, rate_limits_available: false })).toBeNull();
    expect(quotaFromUsageResponse({ ...RESPONSE, rate_limits: null })).toBeNull();
    expect(quotaFromUsageResponse(null)).toBeNull();
    expect(quotaFromUsageResponse("x")).toBeNull();
  });

  test("broken windows are dropped or trimmed, never thrown on", () => {
    const q = quotaFromUsageResponse(
      withLimits({
        five_hour: { utilization: null, resets_at: "2026-11-16T12:00:00Z" },
        seven_day: { utilization: 140, resets_at: "junk" },
        model_scoped: [{ display_name: "Fable", utilization: "50", resets_at: null }, { display_name: "Opus", utilization: -3 }, "x", { utilization: 5 }],
      }),
    );
    expect(q?.fiveHour).toBeUndefined();
    expect(q?.sevenDay).toEqual({ usedPct: 100 });
    expect(q?.models).toBeUndefined();
    expect(q?.blocked).toEqual({ message: "Out of weekly quota" });
    expect(quotaFromUsageResponse(withLimits({ model_scoped: "nope" }))?.models).toBeUndefined();
  });
});

describe("parseLimitMessage", () => {
  const FABLE = "You've hit your Fable limit · resets Nov 16 at 1am (Asia/Saigon). Switch to another model to continue.";

  test("model, date, hour and time zone", () => {
    expect(parseLimitMessage(FABLE, Date.parse("2026-11-15T10:28:00Z"))).toEqual({ model: "Fable", until: Date.parse("2026-11-15T18:00:00Z") });
  });

  test("hour only, machine time zone: the next time that hour comes", () => {
    const now = new Date(2026, 10, 15, 22, 10).getTime();
    expect(parseLimitMessage("You've hit your limit · resets 11pm", now)).toEqual({ until: new Date(2026, 10, 15, 23, 0).getTime() });
    const late = new Date(2026, 10, 15, 23, 30).getTime();
    expect(parseLimitMessage("You've hit your limit · resets 11pm", late).until).toBe(new Date(2026, 10, 16, 23, 0).getTime());
  });

  test("minutes with a time zone", () => {
    expect(parseLimitMessage("You've hit your usage limit · resets 5:30pm (Asia/Saigon)", Date.parse("2026-11-16T02:00:00Z"))).toEqual({
      until: Date.parse("2026-11-16T10:30:00Z"),
    });
  });

  test("a date already past this year means next year", () => {
    expect(parseLimitMessage(FABLE, Date.parse("2026-12-20T00:00:00Z")).until).toBe(Date.parse("2027-11-15T18:00:00Z"));
  });

  test("12am and 12pm", () => {
    expect(parseLimitMessage("resets Nov 16 at 12am (UTC)", Date.parse("2026-11-15T00:00:00Z")).until).toBe(Date.parse("2026-11-16T00:00:00Z"));
    expect(parseLimitMessage("resets Nov 16 at 12pm (UTC)", Date.parse("2026-11-15T00:00:00Z")).until).toBe(Date.parse("2026-11-16T12:00:00Z"));
  });

  test("nothing to read", () => {
    expect(parseLimitMessage("rate limit exceeded", Date.now())).toEqual({});
    expect(parseLimitMessage("You've hit your Fable limit · resets 1am (Mars/Base)", Date.now())).toEqual({ model: "Fable" });
  });
});

test("several full windows: the one that resets last blocks, with its model", () => {
  const q = quotaFromUsageResponse(
    withLimits({
      five_hour: { utilization: 100, resets_at: "2026-11-16T12:00:00Z" },
      seven_day: { utilization: 100, resets_at: "2026-11-22T18:00:00Z" },
      model_scoped: [{ display_name: "Fable", utilization: 100, resets_at: "2026-11-20T00:00:00Z" }],
    }),
  );
  expect(q?.blocked).toEqual({ message: "Out of weekly quota", until: Date.parse("2026-11-22T18:00:00Z") });
  expect(quotaFromUsageResponse(withLimits({ model_scoped: [{ display_name: "Fable", utilization: 100, resets_at: "2026-11-22T18:00:00Z" }] }))?.blocked?.model).toBe("Fable");
});

// A real `agy --output-format json -p /usage` answer (nothing personal in it).
const AGY_USAGE = JSON.parse(fs.readFileSync(new URL("./fixtures/agy-usage.json", import.meta.url), "utf8")) as { command: { data: { groups: { buckets: Record<string, unknown>[] }[] } } };
const agyUsage = (groups: unknown[]) => ({ status: "SUCCESS", command: { name: "usage", data: { groups } } });
const bucket = (remaining: unknown, reset = "2026-12-14T08:15:35Z") => ({ id: "b", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: remaining, reset_time: reset });

describe("quotaFromAgyUsage", () => {
  test("reads the real answer: one group, one bucket is the weekly window", () => {
    const q = quotaFromAgyUsage(AGY_USAGE)!;
    expect(q.sevenDay!.usedPct).toBeCloseTo(100 * (1 - 0.9716320037841797), 6);
    expect(q.sevenDay!.resetsAt).toBe(Date.parse("2026-12-14T08:15:49Z"));
    expect(q.models).toBeUndefined();
    expect(q.blocked).toBeUndefined();
  });

  test("a quarter left is 75 % used", () => {
    expect(quotaFromAgyUsage(agyUsage([{ name: "Gemini Models", buckets: [bucket(0.25)] }]))).toEqual({
      sevenDay: { usedPct: 75, resetsAt: Date.parse("2026-12-14T08:15:35Z") },
    });
  });

  test("several groups become models named after the group", () => {
    const q = quotaFromAgyUsage(
      agyUsage([
        { name: "Gemini Models", buckets: [bucket(0.5)] },
        { name: "Other Models", buckets: [bucket(0.9, "2026-12-15T00:00:00Z")] },
      ]),
    )!;
    expect(q.sevenDay).toBeUndefined();
    expect(q.models).toHaveLength(2);
    expect(q.models![0]).toEqual({ name: "Gemini Models", usedPct: 50, resetsAt: Date.parse("2026-12-14T08:15:35Z") });
    expect(q.models![1]!.name).toBe("Other Models");
    expect(q.models![1]!.usedPct).toBeCloseTo(10, 9);
  });

  test("nothing left blocks the account until the reset", () => {
    expect(quotaFromAgyUsage(agyUsage([{ name: "Gemini Models", buckets: [bucket(0)] }]))).toEqual({
      sevenDay: { usedPct: 100, resetsAt: Date.parse("2026-12-14T08:15:35Z") },
      blocked: { message: "Out of weekly Gemini quota", until: Date.parse("2026-12-14T08:15:35Z") },
    });
  });

  test("a fraction outside 0..1 is clamped; a bucket with no readable fraction is dropped; no reset time is fine", () => {
    expect(quotaFromAgyUsage(agyUsage([{ name: "G", buckets: [bucket(-0.5)] }]))!.sevenDay!.usedPct).toBe(100);
    expect(quotaFromAgyUsage(agyUsage([{ name: "G", buckets: [bucket(7)] }]))!.sevenDay!.usedPct).toBe(0);
    expect(quotaFromAgyUsage(agyUsage([{ name: "G", buckets: [bucket("0.5")] }]))).toBeNull();
    expect(quotaFromAgyUsage(agyUsage([{ name: "G", buckets: [{ remaining_fraction: 0.5 }] }]))).toEqual({ sevenDay: { usedPct: 50 } });
  });

  test.each<[string, unknown]>([
    ["empty object", {}],
    ["null", null],
    ["a string", "Gemini Models 97%"],
    ["an array", []],
    ["no command", { status: "SUCCESS" }],
    ["groups not an array", { command: { data: { groups: {} } } }],
    ["no groups", agyUsage([])],
    ["a group that is not an object", agyUsage([null, "x"])],
    ["buckets not an array", agyUsage([{ name: "G", buckets: 3 }])],
  ])("not the expected shape (%s) is null", (_n, v) => {
    expect(quotaFromAgyUsage(v)).toBeNull();
  });
});

describe("screenText", () => {
  test("drops colours and links, turns cursor-forward into spaces and other cursor moves into line breaks", () => {
    expect(screenText("\x1b[2mA\x1b[22m\x1b[3CB\x1b[2K\x1b[1AC\r\nD\x1b]8;;https://x.example\x07E\x1b]8;;\x07")).toBe("A   B\n\nC\nDE");
    expect(screenText("plain\ntext")).toBe("plain\ntext");
  });
});

describe("quotaFromCursorUsage", () => {
  // What `script` saw while agent showed its /usage panel (a real capture; the folder replaced).
  const RAW = fs.readFileSync(new URL("./fixtures/cursor-usage-panel.raw", import.meta.url), "utf8");
  // The same capture with every escape turned into a line break: labels and their "% used" on separate lines.
  const TXT = fs.readFileSync(new URL("./fixtures/cursor-usage-panel.txt", import.meta.url), "utf8");
  const NOW = new Date(2026, 11, 8, 10, 0).getTime(); // Dec 8 2026, local time
  const JAN7 = new Date(2027, 0, 7).getTime(); // the next Jan 7, local midnight

  test("reads the real panel: Included, Auto and API rows with the reset date, on-demand off", () => {
    const expected = {
      models: [
        { name: "Included", usedPct: 1, resetsAt: JAN7 },
        { name: "Auto", usedPct: 1, resetsAt: JAN7 },
        { name: "API", usedPct: 0, resetsAt: JAN7 },
      ],
      onDemand: false,
    };
    expect(quotaFromCursorUsage(RAW, NOW)).toEqual(expected);
    expect(quotaFromCursorUsage(screenText(RAW), NOW)).toEqual(expected);
    expect(quotaFromCursorUsage(TXT, NOW)).toEqual(expected);
  });

  test("on-demand enabled is read as on", () => {
    expect(quotaFromCursorUsage(TXT.replace("On-Demand       Disabled", "On-Demand       Enabled"), NOW)!.onDemand).toBe(true);
  });

  test("Included at 100 % with on-demand off blocks the account until the reset; with on-demand on it does not", () => {
    const full = TXT.replace("Included        1% used", "Included        100% used");
    expect(quotaFromCursorUsage(full, NOW)!.blocked).toEqual({ message: "Out of included Cursor usage", until: JAN7 });
    expect(quotaFromCursorUsage(full.replace("Disabled", "Enabled"), NOW)!.blocked).toBeUndefined();
    // over 100 is clamped and still blocks; no reset date blocks with no end
    const over = quotaFromCursorUsage(full.replace("100% used", "130% used").replace("Resets Jan 7", ""), NOW)!;
    expect(over.models![0]).toEqual({ name: "Included", usedPct: 100 });
    expect(over.blocked).toEqual({ message: "Out of included Cursor usage" });
  });

  test("a reset date later this year stays in this year; decimals are kept", () => {
    const march = new Date(2026, 2, 1).getTime();
    const snap = quotaFromCursorUsage("Usage Pro Resets Mar 15\n Included  12.5% used\n On-Demand Disabled", march)!;
    expect(snap.models).toEqual([{ name: "Included", usedPct: 12.5, resetsAt: new Date(2026, 2, 15).getTime() }]);
  });

  test("Feb 29 that does not exist this year is taken next year, when it exists then", () => {
    const dec2027 = new Date(2027, 11, 10).getTime();
    expect(quotaFromCursorUsage("Resets Feb 29\nIncluded 3% used", dec2027)!.models![0]!.resetsAt).toBe(new Date(2028, 1, 29).getTime());
    // 2026 and 2027 both lack it: no date rather than a wrong one
    expect(quotaFromCursorUsage("Resets Feb 29\nIncluded 3% used", NOW)!.models![0]!.resetsAt).toBeUndefined();
  });

  test("a panel drawn twice is read from its last drawing", () => {
    const twice = TXT + "\n" + TXT.replace("Included        1% used", "Included        7% used");
    expect(quotaFromCursorUsage(twice, NOW)!.models![0]!.usedPct).toBe(7);
  });

  test.each<[string, unknown]>([
    ["not a string", { models: [] }],
    ["empty", ""],
    ["other wording", "Usage\nIncluded: one percent\nOn-Demand Disabled"],
    ["only Auto and API rows", "Auto 1% used\nAPI 0% used\nOn-Demand Disabled"],
    ["the screen before the panel", "Cursor Agent\nPlan, search, build anything\nAuto\n/Users/x/proj · master"],
  ])("anything else (%s) is null", (_n, v) => {
    expect(quotaFromCursorUsage(v, NOW)).toBeNull();
  });

  test("an unreadable reset date or on-demand value is left out, the numbers stay", () => {
    const snap = quotaFromCursorUsage("Resets Foo 7\nIncluded 3% used\nOn-Demand Maybe", NOW)!;
    expect(snap).toEqual({ models: [{ name: "Included", usedPct: 3 }] });
    expect(quotaFromCursorUsage("Resets Feb 31\nIncluded 3% used", NOW)!.models![0]!.resetsAt).toBeUndefined();
  });
});

describe("quotaFromKeyInfo (LiteLLM /key/info)", () => {
  const KEY_INFO = JSON.parse(fs.readFileSync(new URL("./fixtures/gateway-key-info.json", import.meta.url), "utf8")) as { info: Record<string, unknown> };
  const WEEK_END = Date.parse("2026-12-13T17:00:00+00:00");
  const MONTH_END = Date.parse("2026-12-31T17:00:00+00:00");
  const spent = (week: number, month: number) => ({ ...KEY_INFO, info: { ...KEY_INFO.info, budget_limits_usage: { "7d": { current_spend: week }, "30d": { current_spend: month } } } });

  test("the real answer: 7d is the week, 30d the Month row, with dollars and reset times", () => {
    expect(quotaFromKeyInfo(KEY_INFO)).toEqual({
      sevenDay: { usedPct: 0, resetsAt: WEEK_END, spentUsd: 0, budgetUsd: 4 },
      models: [{ name: "Month", usedPct: 0, resetsAt: MONTH_END, spentUsd: 0, budgetUsd: 10 }],
    });
  });

  test("usedPct is spend over the budget; the dollar amounts are kept as sent", () => {
    const snap = quotaFromKeyInfo(spent(1, 2.5))!;
    expect(snap.sevenDay).toEqual({ usedPct: 25, resetsAt: WEEK_END, spentUsd: 1, budgetUsd: 4 });
    expect(snap.models![0]).toEqual({ name: "Month", usedPct: 25, resetsAt: MONTH_END, spentUsd: 2.5, budgetUsd: 10 });
    expect(snap.blocked).toBeUndefined();
  });

  test("a spend at the budget blocks the account until that window resets", () => {
    expect(quotaFromKeyInfo(spent(4, 2))!.blocked).toEqual({ message: "Out of weekly budget", until: WEEK_END });
    expect(quotaFromKeyInfo(spent(1, 10.5))!.blocked).toEqual({ message: "Out of monthly budget", until: MONTH_END });
    expect(quotaFromKeyInfo(spent(1, 10.5))!.models![0]!.usedPct).toBe(100); // clamped, the dollars stay
    expect(quotaFromKeyInfo(spent(1, 10.5))!.models![0]!.spentUsd).toBe(10.5);
  });

  test("both full: usable again only after the later reset", () => {
    expect(quotaFromKeyInfo(spent(4, 10))!.blocked).toEqual({ message: "Out of monthly budget", until: MONTH_END });
  });

  test("one budget only gives one window", () => {
    const only = (d: string) => ({ info: { budget_limits: [{ budget_duration: d, max_budget: 4, reset_at: "2026-12-13T17:00:00+00:00" }], budget_limits_usage: { [d]: { current_spend: 1 } } } });
    expect(quotaFromKeyInfo(only("7d"))).toEqual({ sevenDay: { usedPct: 25, resetsAt: WEEK_END, spentUsd: 1, budgetUsd: 4 } });
    expect(quotaFromKeyInfo(only("30d"))).toEqual({ models: [{ name: "Month", usedPct: 25, resetsAt: WEEK_END, spentUsd: 1, budgetUsd: 4 }] });
  });

  test("a window with a bad number, a missing usage, no budget or another duration is left out", () => {
    const withLimits = (limits: unknown[], usage: unknown) => ({ info: { budget_limits: limits, budget_limits_usage: usage } });
    const l7 = { budget_duration: "7d", max_budget: 4, reset_at: "2026-12-13T17:00:00+00:00" };
    const l30 = { budget_duration: "30d", max_budget: 10, reset_at: "2026-12-31T17:00:00+00:00" };
    expect(quotaFromKeyInfo(withLimits([l7, l30], { "7d": { current_spend: "1" }, "30d": { current_spend: 2 } }))!.sevenDay).toBeUndefined();
    expect(quotaFromKeyInfo(withLimits([l7, l30], { "30d": { current_spend: 2 } }))!.sevenDay).toBeUndefined();
    expect(quotaFromKeyInfo(withLimits([{ ...l7, max_budget: 0 }, l30], { "7d": { current_spend: 0 }, "30d": { current_spend: 2 } }))!.sevenDay).toBeUndefined();
    expect(quotaFromKeyInfo(withLimits([{ ...l7, max_budget: null }, l30], { "7d": { current_spend: 0 }, "30d": { current_spend: 2 } }))!.sevenDay).toBeUndefined();
    expect(quotaFromKeyInfo(withLimits([{ ...l7, budget_duration: "1d" }, l30], { "1d": { current_spend: 0 }, "30d": { current_spend: 2 } }))!.sevenDay).toBeUndefined();
    expect(quotaFromKeyInfo(withLimits([l7, l30], { "7d": { current_spend: -1 }, "30d": { current_spend: 2 } }))!.sevenDay).toBeUndefined();
  });

  test("a reset time that cannot be read is left out, the numbers stay and a full window blocks without an end", () => {
    const snap = quotaFromKeyInfo({ info: { budget_limits: [{ budget_duration: "7d", max_budget: 4, reset_at: "soon" }], budget_limits_usage: { "7d": { current_spend: 4 } } } })!;
    expect(snap.sevenDay).toEqual({ usedPct: 100, spentUsd: 4, budgetUsd: 4 });
    expect(snap.blocked).toEqual({ message: "Out of weekly budget" });
  });

  test.each<[string, unknown]>([
    ["not an object", "nope"],
    ["no info", {}],
    ["no budgets (a key with none)", { info: { budget_limits: [], budget_limits_usage: {} } }],
    ["budget_limits null", { info: { budget_limits: null } }],
    ["info an array", { info: [] }],
    ["null", null],
  ])("anything else (%s) is null", (_n, v) => {
    expect(quotaFromKeyInfo(v)).toBeNull();
  });
});
