/** Job duration estimates for the production plan chart (flag `production_plan`, D7, D9). */

/** One finished job of the project: plan approval to change request, and its plan's step count. */
export interface HistoryEntry {
  duration_ms: number;
  /** Null when the stored plan is missing or invalid. */
  steps: number | null;
}

export interface Estimate {
  low_ms: number;
  high_ms: number;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** Fewer finished jobs than this: use the fixed defaults. */
export const MIN_HISTORY = 3;

/** The p-th percentile (0..1) of sorted values, with linear interpolation. */
export function percentile(sorted: readonly number[], p: number): number {
  if (!sorted.length) return 0;
  const at = (sorted.length - 1) * p;
  const lo = Math.floor(at);
  const hi = Math.ceil(at);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (at - lo);
}

/**
 * The estimate of a job. Without a plan (`stepCount` null): the median duration of the finished
 * jobs, or 1 to 3 hours with fewer than 3 (D7). With a plan of N steps: the 25th to 75th
 * percentile of duration per step times N, or 20N to 60N minutes with fewer than 3 (D9).
 */
export function estimateFor(stepCount: number | null, history: readonly HistoryEntry[]): Estimate {
  if (stepCount === null || stepCount <= 0) {
    if (history.length < MIN_HISTORY) return { low_ms: HOUR, high_ms: 3 * HOUR };
    const median = percentile([...history.map((h) => h.duration_ms)].sort((a, b) => a - b), 0.5);
    return { low_ms: median, high_ms: median };
  }
  const perStep = history
    .filter((h): h is HistoryEntry & { steps: number } => h.steps !== null && h.steps > 0)
    .map((h) => h.duration_ms / h.steps)
    .sort((a, b) => a - b);
  if (perStep.length < MIN_HISTORY) return { low_ms: 20 * MINUTE * stepCount, high_ms: 60 * MINUTE * stepCount };
  return { low_ms: percentile(perStep, 0.25) * stepCount, high_ms: percentile(perStep, 0.75) * stepCount };
}
