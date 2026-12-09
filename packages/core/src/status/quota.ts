// Reads plan quota out of what Claude reports. Every input is untrusted and may change shape (the SDK usage call is
// experimental): anything that is not the expected type is dropped, never thrown on.
import type { QuotaWindow } from "../types.js";

export interface QuotaSnapshot {
  fiveHour?: QuotaWindow;
  sevenDay?: QuotaWindow;
  models?: (QuotaWindow & { name: string })[];
  blocked?: { message: string; model?: string; until?: number };
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const clampPct = (n: number) => Math.min(100, Math.max(0, n));

function windowOf(pct: unknown, resetsAt: number | undefined): QuotaWindow | undefined {
  if (typeof pct !== "number" || !Number.isFinite(pct) || pct < 0) return undefined;
  return { usedPct: clampPct(pct), ...(resetsAt !== undefined && Number.isFinite(resetsAt) ? { resetsAt } : {}) };
}

const isoMs = (v: unknown) => (typeof v === "string" ? Date.parse(v) : NaN);
const optMs = (n: number) => (Number.isNaN(n) ? undefined : n);

/** Response of the Agent SDK's usage call (utilization 0..100, resets_at ISO). */
export function quotaFromUsageResponse(res: unknown): QuotaSnapshot | null {
  if (!isObject(res) || res.rate_limits_available !== true || !isObject(res.rate_limits)) return null;
  const rl = res.rate_limits;
  const sdkWindow = (w: unknown) => (isObject(w) ? windowOf(w.utilization, optMs(isoMs(w.resets_at))) : undefined);
  const out: QuotaSnapshot = {};
  const full: NonNullable<QuotaSnapshot["blocked"]>[] = [];
  const fiveHour = sdkWindow(rl.five_hour);
  if (fiveHour) {
    out.fiveHour = fiveHour;
    if (fiveHour.usedPct >= 100) full.push({ message: "Out of 5-hour quota", ...(fiveHour.resetsAt ? { until: fiveHour.resetsAt } : {}) });
  }
  const sevenDay = sdkWindow(rl.seven_day);
  if (sevenDay) {
    out.sevenDay = sevenDay;
    if (sevenDay.usedPct >= 100) full.push({ message: "Out of weekly quota", ...(sevenDay.resetsAt ? { until: sevenDay.resetsAt } : {}) });
  }
  if (Array.isArray(rl.model_scoped)) {
    const models: (QuotaWindow & { name: string })[] = [];
    for (const m of rl.model_scoped) {
      if (!isObject(m) || typeof m.display_name !== "string" || !m.display_name) continue;
      const w = sdkWindow(m);
      if (!w) continue;
      models.push({ name: m.display_name, ...w });
      if (w.usedPct >= 100) full.push({ message: `Out of weekly quota for ${m.display_name}`, model: m.display_name, ...(w.resetsAt ? { until: w.resetsAt } : {}) });
    }
    if (models.length) out.models = models;
  }
  // Several full windows: the account is usable only once the last of them resets.
  const last = full.reduce<(typeof full)[number] | undefined>((a, b) => (!a || (b.until ?? Infinity) > (a.until ?? Infinity) ? b : a), undefined);
  if (last) out.blocked = last;
  return out;
}

/**
 * What `agy --output-format json -p /usage` printed: `command.data.groups[].buckets[]`, each bucket with a
 * `remaining_fraction` (0..1) and an ISO `reset_time`. One group with one bucket is the weekly window; several groups
 * are `models` named after the group (a group with several buckets counts by its most used one). A bucket with nothing
 * left blocks the account until its reset. Anything else is null: the answer proves nothing.
 */
export function quotaFromAgyUsage(res: unknown): QuotaSnapshot | null {
  const groups = isObject(res) && isObject(res.command) && isObject(res.command.data) ? res.command.data.groups : undefined;
  if (!Array.isArray(groups)) return null;
  const read: { name: string; window: QuotaWindow }[] = [];
  for (const g of groups) {
    if (!isObject(g) || !Array.isArray(g.buckets)) continue;
    let best: QuotaWindow | undefined;
    for (const b of g.buckets) {
      if (!isObject(b) || typeof b.remaining_fraction !== "number" || !Number.isFinite(b.remaining_fraction)) continue;
      const w = windowOf(clampPct(100 * (1 - b.remaining_fraction)), optMs(isoMs(b.reset_time)));
      if (w && (!best || w.usedPct > best.usedPct)) best = w;
    }
    if (best) read.push({ name: typeof g.name === "string" && g.name ? g.name : "Gemini", window: best });
  }
  if (read.length === 0) return null;
  const out: QuotaSnapshot = {};
  const only = groups.length === 1 && isObject(groups[0]) && Array.isArray(groups[0].buckets) && groups[0].buckets.length === 1;
  if (only) out.sevenDay = read[0]!.window;
  else out.models = read.map((r) => ({ name: r.name, ...r.window }));
  const full = read.map((r) => r.window).filter((w) => w.usedPct >= 100);
  if (full.length) {
    // Several full windows: usable again only once the last of them resets.
    const until = full.every((w) => w.resetsAt !== undefined) ? Math.max(...full.map((w) => w.resetsAt!)) : undefined;
    out.blocked = { message: "Out of weekly Gemini quota", ...(until !== undefined ? { until } : {}) };
  }
  return out;
}

const WEEK_BUDGET = "7d";
const MONTH_BUDGET = "30d";

/**
 * What a LiteLLM gateway answers on `GET /key/info`: `info.budget_limits[]` (`budget_duration`, `max_budget`, `reset_at`)
 * and `info.budget_limits_usage.<duration>.current_spend`. The "7d" budget is `sevenDay`, the "30d" one a `models` row
 * named Month, each with the dollars (`spentUsd`, `budgetUsd`). A spend at the budget blocks the account until that
 * window resets (the later one when both are full). A key with no usable budget, or any other shape, is null.
 */
export function quotaFromKeyInfo(res: unknown): QuotaSnapshot | null {
  const info = isObject(res) && isObject(res.info) ? res.info : undefined;
  const limits = info?.budget_limits;
  if (!info || !Array.isArray(limits)) return null;
  const usage = isObject(info.budget_limits_usage) ? info.budget_limits_usage : {};
  const read = (duration: string): QuotaWindow | undefined => {
    const limit = limits.find((l: unknown) => isObject(l) && l.budget_duration === duration);
    const used = usage[duration];
    if (!isObject(limit) || !isObject(used)) return undefined;
    const max = limit.max_budget;
    const spent = used.current_spend;
    if (typeof max !== "number" || !Number.isFinite(max) || max <= 0 || typeof spent !== "number" || !Number.isFinite(spent) || spent < 0) return undefined;
    const w = windowOf(clampPct((spent / max) * 100), optMs(isoMs(limit.reset_at)));
    return w && { ...w, spentUsd: spent, budgetUsd: max };
  };
  const week = read(WEEK_BUDGET);
  const month = read(MONTH_BUDGET);
  if (!week && !month) return null;
  const out: QuotaSnapshot = {};
  if (week) out.sevenDay = week;
  if (month) out.models = [{ name: "Month", ...month }];
  const full = [week && { w: week, message: "Out of weekly budget" }, month && { w: month, message: "Out of monthly budget" }].filter((f): f is { w: QuotaWindow; message: string } => !!f && f.w.usedPct >= 100);
  // Several full windows: usable again only once the last of them resets.
  const last = full.reduce<(typeof full)[number] | undefined>((a, b) => (!a || (b.w.resetsAt ?? Infinity) > (a.w.resetsAt ?? Infinity) ? b : a), undefined);
  if (last) out.blocked = { message: last.message, ...(last.w.resetsAt !== undefined ? { until: last.w.resetsAt } : {}) };
  return out;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/**
 * The text of what a program drew on a terminal: colours, links and other escapes dropped, a cursor-forward
 * (`ESC[nC`) turned into n spaces and any other cursor move or erase into a line break.
 */
export function screenText(raw: string): string {
  return raw
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/g, "") // OSC: links, title, terminal queries
    .replace(/\x1b\[(\d*)C/g, (_m, n: string) => " ".repeat(Math.min(Number(n || 1), 500)))
    .replace(/\x1b\[[0-9;:?<>=]*m/g, "") // colours
    .replace(/\x1b\[[0-9;:?<>=]*[ -/]*[@-~]/g, "\n") // other CSI: cursor moves, erases, modes
    .replace(/\x1b[@-_]?/g, "")
    .replace(/\r\n?/g, "\n")
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
}

/** The last match of a global regex in `text`. */
function lastMatch(re: RegExp, text: string): RegExpExecArray | undefined {
  let found: RegExpExecArray | undefined;
  for (let m = re.exec(text); m; m = re.exec(text)) found = m;
  return found;
}

const DAY_MS = 24 * 60 * 60_000;

/**
 * Local midnight of the next `<Mon> <day>` after `now`. On the day itself the reset is due some time today, so the
 * answer is the end of today rather than a year later. A day that does not exist this year (Feb 29) is taken next
 * year when it exists then. Undefined otherwise.
 */
function nextLocalDate(mon: string, day: number, now: number): number | undefined {
  const mo = MONTHS.indexOf(mon.toLowerCase());
  if (mo < 0 || day < 1 || day > 31) return undefined;
  const at = (y: number) => {
    const d = new Date(y, mo, day);
    return d.getMonth() === mo && d.getDate() === day ? d.getTime() : undefined;
  };
  const year = new Date(now).getFullYear();
  const t = at(year);
  if (t === undefined || t > now) return t ?? at(year + 1);
  if (now - t < DAY_MS) return new Date(year, mo, day + 1).getTime();
  return at(year + 1);
}

const CURSOR_ROWS = ["Included", "Auto", "API"] as const;

/**
 * What agent's interactive `/usage` panel shows (the screen text, escapes allowed): rows `Included N% used`,
 * `Auto N% used`, `API N% used` (label and number on one line or two), `Resets <Mon> <D>`, `On-Demand Enabled|Disabled`.
 * The rows become `models` with the reset date (local midnight) as `resetsAt`; Included is the plan's own use. Included
 * at 100 % with on-demand off blocks the account until the reset. A panel drawn more than once is read from its last
 * drawing. No readable Included row: null, the text proves nothing.
 */
export function quotaFromCursorUsage(text: unknown, now: number = Date.now()): (QuotaSnapshot & { onDemand?: boolean }) | null {
  if (typeof text !== "string") return null;
  const t = screenText(text);
  const resets = lastMatch(/\bResets\s+([A-Za-z]{3})[A-Za-z]*\.?\s+(\d{1,2})\b/g, t);
  const resetsAt = resets ? nextLocalDate(resets[1]!, Number(resets[2]), now) : undefined;
  const models: (QuotaWindow & { name: string })[] = [];
  for (const name of CURSOR_ROWS) {
    const m = lastMatch(new RegExp(`(?:^|\\s)${name}\\s+(\\d{1,3}(?:\\.\\d+)?)\\s*% used`, "g"), t);
    const w = m ? windowOf(Number(m[1]), resetsAt) : undefined;
    if (w) models.push({ name, ...w });
  }
  const included = models.find((m) => m.name === "Included");
  if (!included) return null;
  const out: QuotaSnapshot & { onDemand?: boolean } = { models };
  const onDemand = lastMatch(/\bOn-Demand\s+(Enabled|Disabled)\b/gi, t);
  if (onDemand) out.onDemand = onDemand[1]!.toLowerCase() === "enabled";
  if (included.usedPct >= 100 && out.onDemand === false) {
    out.blocked = { message: "Out of included Cursor usage", ...(resetsAt !== undefined ? { until: resetsAt } : {}) };
  }
  return out;
}

const RESETS = /resets (?:([A-Za-z]{3}) (\d{1,2}) at )?(\d{1,2})(?::(\d{2}))?\s*(am|pm)(?: \(([^)]+)\))?/i;

/** Offset (ms) of `timeZone` from UTC at instant `t`; throws RangeError for an unknown zone. */
function zoneOffset(t: number, timeZone: string): number {
  const name = new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "longOffset" }).formatToParts(t).find((p) => p.type === "timeZoneName")?.value ?? "";
  const m = /GMT([+-])(\d{2}):?(\d{2})?/.exec(name);
  if (!m) return 0; // "GMT" alone
  return (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3] ?? 0)) * 60_000;
}

/** Epoch ms of a wall-clock time in `timeZone` (or the machine's zone when undefined). */
function wallTime(y: number, mo: number, d: number, h: number, mi: number, timeZone: string | undefined): number {
  if (!timeZone) return new Date(y, mo, d, h, mi).getTime();
  const guess = Date.UTC(y, mo, d, h, mi);
  let t = guess - zoneOffset(guess, timeZone);
  t = guess - zoneOffset(t, timeZone); // second pass settles a DST edge
  return t;
}

/** Wall-clock parts of instant `t` in `timeZone` (or the machine's zone). */
function partsAt(t: number, timeZone: string | undefined): { y: number; mo: number; d: number } {
  if (!timeZone) {
    const dt = new Date(t);
    return { y: dt.getFullYear(), mo: dt.getMonth(), d: dt.getDate() };
  }
  const dt = new Date(t + zoneOffset(t, timeZone));
  return { y: dt.getUTCFullYear(), mo: dt.getUTCMonth(), d: dt.getUTCDate() };
}

/**
 * Best effort on Claude Code's limit text, e.g. "You've hit your Fable limit · resets Nov 16 at 1am (Asia/Saigon)".
 * `until` is the next such time after `now`; missing when the text or the time zone cannot be read.
 */
export function parseLimitMessage(message: string, now: number): { model?: string; until?: number } {
  const out: { model?: string; until?: number } = {};
  const model = /hit your (.+?) limit/i.exec(message)?.[1]?.trim();
  if (model && model.toLowerCase() !== "usage") out.model = model;
  const m = RESETS.exec(message);
  if (!m) return out;
  const [, mon, day, hour, minute, ampm, zone] = m;
  const h12 = Number(hour);
  const mi = Number(minute ?? 0);
  if (h12 < 1 || h12 > 12 || mi > 59) return out;
  const h = (h12 % 12) + (ampm!.toLowerCase() === "pm" ? 12 : 0);
  try {
    const today = partsAt(now, zone);
    if (mon) {
      const mo = MONTHS.indexOf(mon.toLowerCase());
      if (mo < 0) return out;
      let t = wallTime(today.y, mo, Number(day), h, mi, zone);
      if (t <= now) t = wallTime(today.y + 1, mo, Number(day), h, mi, zone);
      out.until = t;
    } else {
      let t = wallTime(today.y, today.mo, today.d, h, mi, zone);
      if (t <= now) t = wallTime(today.y, today.mo, today.d + 1, h, mi, zone);
      out.until = t;
    }
  } catch {
    // unknown time zone: no reset time
  }
  return out;
}
