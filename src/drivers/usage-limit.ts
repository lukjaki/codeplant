/** The agent stopped because the account hit its usage limit; it can work again after the reset. */
export interface UsageLimit {
  /** The agent's own message. */
  message: string;
  /** When the limit resets (ISO time), if the message says so. */
  resetAt?: string;
}

/**
 * Claude Code usage-limit messages, for example "You've hit your 5-hour limit · resets 2:10pm (Europe/Warsaw)"
 * or "Claude AI usage limit reached|1751371800". The match is narrow on purpose: a setup failure such as
 * "Invalid API key · Please run /login" must still escalate.
 */
const LIMIT = /\b(?:you've|you have) hit your\b[^.\n]*\blimit\b|\busage limit reached\b/i;
const RESET_CLOCK = /\bresets\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*\(([A-Za-z0-9_+\-/]+)\)/i;
const RESET_EPOCH = /usage limit reached\|(\d{10})\b/i;

export function parseUsageLimit(message: string, now: Date = new Date()): UsageLimit | undefined {
  if (!LIMIT.test(message)) return undefined;
  const epoch = RESET_EPOCH.exec(message);
  if (epoch) return { message, resetAt: new Date(Number(epoch[1]) * 1000).toISOString() };
  const clock = RESET_CLOCK.exec(message);
  if (!clock) return { message };
  let hour = Number(clock[1]);
  const minute = Number(clock[2] ?? "0");
  const meridiem = clock[3]?.toLowerCase();
  if (meridiem === "pm" && hour < 12) hour += 12;
  if (meridiem === "am" && hour === 12) hour = 0;
  if (hour > 23 || minute > 59) return { message };
  const resetAt = nextClockTime(hour, minute, clock[4]!, now);
  return resetAt ? { message, resetAt: resetAt.toISOString() } : { message };
}

/** The first moment after `now` when the clock in `timeZone` shows hour:minute. Undefined for an unknown zone. */
export function nextClockTime(hour: number, minute: number, timeZone: string, now: Date): Date | undefined {
  let today: { y: number; m: number; d: number };
  try {
    today = wallClock(now, timeZone);
  } catch {
    return undefined; // Intl rejects an unknown time zone with a RangeError.
  }
  for (let addDays = 0; addDays <= 1; addDays++) {
    const t = zonedTime(today.y, today.m, today.d + addDays, hour, minute, timeZone);
    if (t.getTime() > now.getTime()) return t;
  }
  return undefined;
}

function wallClock(t: Date, timeZone: string): { y: number; m: number; d: number; h: number; min: number; s: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  }).formatToParts(t);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? "0");
  return { y: get("year"), m: get("month"), d: get("day"), h: get("hour"), min: get("minute"), s: get("second") };
}

/** The offset of `timeZone` from UTC at instant `t`, in milliseconds. */
function offsetMs(t: number, timeZone: string): number {
  const w = wallClock(new Date(t), timeZone);
  return Date.UTC(w.y, w.m - 1, w.d, w.h, w.min, w.s) - Math.floor(t / 1000) * 1000;
}

/** The instant when the wall clock in `timeZone` shows the given date and time (month is 1-based). */
function zonedTime(y: number, m: number, d: number, h: number, min: number, timeZone: string): Date {
  const asUtc = Date.UTC(y, m - 1, d, h, min);
  let t = asUtc - offsetMs(asUtc, timeZone);
  t = asUtc - offsetMs(t, timeZone); // A second pass corrects the offset near a daylight-saving change.
  return new Date(t);
}
