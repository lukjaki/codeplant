import { needsAttention, type JobInfo } from "./jobs.js";
import type { Clock } from "./ports.js";
import type { Settings } from "./settings.js";

export interface Notice {
  jobId: string;
  projectId: string;
  ticketNumber: number;
  kind: "waiting" | "reminder";
  title: string;
  body: string;
  sound: boolean;
}

export interface NotificationResult {
  waiting: number;
  notifications: Notice[];
}

export interface NotificationRule {
  /** Takes the current job list and returns the waiting count and the notifications to show. */
  process(jobs: readonly JobInfo[]): NotificationResult;
}

export interface NotificationRuleOptions {
  clock: Clock;
  /** Returns the current settings, so a change in Settings applies at the next list. */
  settings: () => Settings;
}

const HOUR_MS = 60 * 60 * 1000;

/**
 * The notification rule. The first list only records which jobs wait (AC-9).
 * Later lists emit one "waiting" notice for each job that starts to wait (AC-8).
 * With reminders on, a job that still waits gets one reminder each remindEveryHours (AC-11).
 * With notify off, the rule emits nothing, but the waiting count still updates (AC-10).
 */
export function createNotificationRule(opts: NotificationRuleOptions): NotificationRule {
  const { clock } = opts;
  /** Job and decision → the time of its last notice, or when the rule first saw it wait. */
  let waitingSince: Map<string, number> | undefined;

  return {
    process(jobs) {
      const settings = opts.settings();
      const now = clock.now();
      const first = waitingSince === undefined;
      const before = waitingSince ?? new Map<string, number>();
      const next = new Map<string, number>();
      const notifications: Notice[] = [];

      for (const job of jobs) {
        if (!needsAttention(job.state)) continue;
        const key = JSON.stringify([job.id, job.state]);
        const since = before.get(key);
        if (since === undefined) {
          next.set(key, now);
          if (!first && settings.notify) notifications.push(notice(job, "waiting", settings.sound));
          continue;
        }
        if (settings.notify && settings.remind && now - since >= settings.remindEveryHours * HOUR_MS) {
          notifications.push(notice(job, "reminder", settings.sound));
          next.set(key, now);
        } else {
          next.set(key, since);
        }
      }

      waitingSince = next;
      return { waiting: next.size, notifications };
    },
  };
}

function notice(job: JobInfo, kind: Notice["kind"], sound: boolean): Notice {
  const where = `${job.project_id} #${job.ticket_number}`;
  return {
    jobId: job.id,
    projectId: job.project_id,
    ticketNumber: job.ticket_number,
    kind,
    title: kind === "waiting" ? `${where} waits for you` : `${where} still waits for you`,
    body: `${job.state.charAt(0).toUpperCase() + job.state.slice(1).replaceAll("_", " ")}. Open the work order on the factory floor.`,
    sound,
  };
}
