/** Pure helpers for editing the production plan chart (flag `production_plan`). No DOM types. */

/** The order after a drag: `jobId` moves before `beforeId`, or to the end for null. */
export function reorder(order: readonly string[], jobId: string, beforeId: string | null): string[] {
  const rest = order.filter((id) => id !== jobId);
  const at = beforeId === null ? -1 : rest.indexOf(beforeId);
  rest.splice(at < 0 ? rest.length : at, 0, jobId);
  return rest;
}

/** A chart edge time: epoch ms, an ISO time or a Date. */
export type ChartTime = number | string | Date;

const ms = (t: ChartTime): number => (typeof t === "number" ? t : new Date(t).getTime());

/** The ISO time at a position on the chart: `fraction` 0 is `from`, 1 is `to`. */
export function timeAt(fraction: number, from: ChartTime, to: ChartTime): string {
  const f = Math.min(1, Math.max(0, Number.isFinite(fraction) ? fraction : 0));
  const a = ms(from);
  return new Date(a + f * (ms(to) - a)).toISOString();
}

/** A time as HH:MM in a timezone (the browser timezone for null). */
export function hmIn(time: string, timezone: string | null): string {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: timezone ?? undefined, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(
    new Date(time),
  );
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "00";
  return `${get("hour")}:${get("minute")}`;
}

/** The window after a drag of its start or end edge to `time`, as HH:MM in the project timezone. */
export function windowFromDrag(
  edge: "start" | "end",
  time: string,
  window: { start: string; end: string },
  timezone: string | null,
): { start: string; end: string } {
  return { ...window, [edge]: hmIn(time, timezone) };
}
