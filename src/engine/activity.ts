import type { AgentActivity } from "../drivers/types.js";
import type { JobActivity } from "../store/types.js";

/** codeplant writes the activity of a running station to the store at most this often. */
export const ACTIVITY_WRITE_INTERVAL_MS = 15_000;

export interface ActivityTrackerOptions {
  station: string;
  /** Stores the activity (only the job's `activity` field). */
  write: (activity: JobActivity) => Promise<void>;
  /** Injectable clock (ms since the epoch). */
  now?: () => number;
  intervalMs?: number;
}

/**
 * The live activity of one station run (flag `factory_activity`). It keeps the latest activity in
 * memory on every message, and writes it at the station start, at most once every interval on new
 * messages, and once at the end. Writes run one after another, never in parallel.
 */
export class ActivityTracker {
  private readonly now: () => number;
  private readonly intervalMs: number;
  private activity: JobActivity;
  private lastWriteMs = Number.NEGATIVE_INFINITY;
  private writes: Promise<void> = Promise.resolve();

  constructor(private readonly opts: ActivityTrackerOptions) {
    this.now = opts.now ?? Date.now;
    this.intervalMs = opts.intervalMs ?? ACTIVITY_WRITE_INTERVAL_MS;
    const started = new Date(this.now()).toISOString();
    this.activity = { at: started, action: `starting ${opts.station}`, message_count: 0, station_started_at: started, verify_check: null };
  }

  /** The in-memory activity, newer than the stored one. */
  current(): JobActivity {
    return { ...this.activity };
  }

  /** Write the activity at the station start. */
  start(): Promise<void> {
    return this.flush();
  }

  /** Count one agent message. Writes only when the last write is at least one interval old. */
  record(update: AgentActivity): void {
    this.activity = { ...this.activity, at: update.at, action: update.action, message_count: this.activity.message_count + 1 };
    if (this.now() - this.lastWriteMs >= this.intervalMs) {
      // A failed intermediate write is not fatal: the final write in finish() reports errors.
      this.flush().catch(() => {});
    }
  }

  /** A Verify check starts: record its id, start time and action, and write at once. */
  check(id: string): Promise<void> {
    this.activity = { ...this.activity, at: new Date(this.now()).toISOString(), action: `checking ${id}`, verify_check: id };
    return this.flush();
  }

  /** Wait for pending writes, then write the final activity. */
  async finish(): Promise<JobActivity> {
    await this.flush();
    return this.current();
  }

  private flush(): Promise<void> {
    this.lastWriteMs = this.now();
    const next = this.writes.catch(() => {}).then(() => this.opts.write(this.current()));
    this.writes = next;
    return next;
  }
}
