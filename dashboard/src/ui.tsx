import { useEffect, useState, type ReactNode } from "react";

/** Stencil split-flap digits. Always at least two digits ("02"). */
export function SplitFlap({ value, small = false, label }: { value: number | string; small?: boolean; label?: string }) {
  const text = typeof value === "number" ? String(Math.max(0, value)).padStart(2, "0") : value.padStart(2, " ");
  return (
    <span className={`flaps${small ? " sm" : ""}`} aria-label={label ?? String(value)} role="img">
      {[...text].map((ch, i) => (
        <span key={i} className="flap" aria-hidden="true">
          {ch}
        </span>
      ))}
    </span>
  );
}

/** A thin bar with a reference tick, in place of a gauge. */
export function Meter({ label, value, fill, tick, warn = false, title }: { label: string; value: ReactNode; fill?: number; tick?: number; warn?: boolean; title?: string }) {
  const clamp = (n: number) => `${Math.max(0, Math.min(1, n)) * 100}%`;
  return (
    <div className={`meter${warn ? " warn" : ""}`} title={title}>
      <span className="row">
        <span>{label}</span>
        <span className="value">{value}</span>
      </span>
      {fill !== undefined && (
        <span className="track">
          <span className="fill" style={{ width: clamp(fill) }} />
          {tick !== undefined && <span className="tick" style={{ left: clamp(tick) }} />}
        </span>
      )}
    </div>
  );
}

/** Current time, refreshed on an interval, for ages. */
export function useNow(everyMs = 15000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(t);
  }, [everyMs]);
  return now;
}

/** Acknowledged alarm keys, kept in localStorage so a reload doesn't re-flash old alarms. */
export function useAcked(): [ReadonlySet<string>, (keys: string[]) => void] {
  const [acked, setAcked] = useState<ReadonlySet<string>>(() => {
    try {
      return new Set(JSON.parse(localStorage.getItem("codeplant.acked") ?? "[]") as string[]);
    } catch {
      return new Set();
    }
  });
  const ack = (keys: string[]) =>
    setAcked((prev) => {
      const next = new Set([...prev, ...keys]);
      // keep the store small: the newest 500 keys
      const list = [...next].slice(-500);
      try {
        localStorage.setItem("codeplant.acked", JSON.stringify(list));
      } catch {
        /* storage full or disabled: acknowledgement lasts for this session */
      }
      return new Set(list);
    });
  return [acked, ack];
}

/** True while the user is typing in a field, so single-key shortcuts stay out of the way. */
export function typing(e: KeyboardEvent): boolean {
  const t = e.target as HTMLElement | null;
  return !!t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable);
}
