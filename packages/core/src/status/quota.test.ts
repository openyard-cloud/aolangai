import { describe, test, expect } from "vitest";
import fs from "node:fs";
import { parseLimitMessage, quotaFromAgyUsage, quotaFromUsageResponse } from "./quota.js";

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
