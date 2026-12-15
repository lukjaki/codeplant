import { hostname } from "node:os";
import type { Engine } from "./engine/engine.js";
import { isOn } from "./flags.js";
import type { Heartbeat, JobStore } from "./store/types.js";

export interface HeartbeatWriterOptions {
  store: JobStore;
  engine: Pick<Engine, "activeRuns" | "lastTickAt" | "afterTick">;
  pollIntervalSeconds: number;
  host?: string;
  pid?: number;
  now?: () => Date;
  log?: (m: string) => void;
}

/**
 * Writes the liveness record of this factory process (flag `factory_activity`): once at start,
 * every poll interval, and after each engine tick. Only the loop modes (`run`, `start`, `serve`) start one.
 */
export class HeartbeatWriter {
  private timer: NodeJS.Timeout | null = null;
  private pending: Promise<void> = Promise.resolve();
  private readonly host: string;
  private readonly pid: number;
  private readonly now: () => Date;
  private readonly log: (m: string) => void;

  constructor(private readonly opts: HeartbeatWriterOptions) {
    this.host = opts.host ?? hostname();
    this.pid = opts.pid ?? process.pid;
    this.now = opts.now ?? (() => new Date());
    this.log = opts.log ?? (() => {});
  }

  /** Write one heartbeat. A failed write is logged and never thrown, so the loop keeps going. */
  beat(): Promise<void> {
    const hb: Heartbeat = {
      host: this.host,
      pid: this.pid,
      written_at: this.now().toISOString(),
      last_tick_at: this.opts.engine.lastTickAt,
      poll_interval_seconds: this.opts.pollIntervalSeconds,
      jobs: this.opts.engine.activeRuns(),
    };
    const write = this.pending.then(() =>
      this.opts.store.writeHeartbeat(hb).catch((e: unknown) => {
        this.log(`heartbeat write failed: ${(e as Error).message}`);
      }),
    );
    this.pending = write;
    return write;
  }

  start(): void {
    if (!isOn("factory_activity") || this.timer) return;
    void this.beat();
    this.timer = setInterval(() => void this.beat(), this.opts.pollIntervalSeconds * 1000);
    this.timer.unref();
    this.opts.engine.afterTick = () => this.beat();
  }

  /** Stop the timer and the tick hook, then wait for a write in progress. Call it before the store closes. */
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.opts.engine.afterTick = undefined;
    await this.pending;
  }
}
