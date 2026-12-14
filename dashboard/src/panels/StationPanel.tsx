import { useEffect, useState } from "react";
import { api } from "../api.ts";
import { STATION_LABELS } from "../floor/art.ts";
import { duration, pct, stateLabel, usd } from "../format.ts";
import type { FloorState } from "../reducer.ts";
import type { Station, StationStats } from "../types.ts";

interface Props {
  station: Station;
  floor: FloorState;
  onJob(id: string): void;
  onClose(): void;
}

export function StationPanel({ station, floor, onJob, onClose }: Props) {
  const [stats, setStats] = useState<StationStats | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    const load = () =>
      api.stations().then(
        (all) => alive && (setStats(all.find((s) => s.station === station) ?? null), setError(null)),
        (e: unknown) => alive && setError(String(e)),
      );
    void load();
    const t = setInterval(load, 5000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [station]);

  const here = Object.values(floor.crates).filter(
    (c) => c.station === station && c.status !== "forked" && c.status !== "exiting" && c.status !== "removed",
  );

  return (
    <aside className="panel">
      <header>
        <h2>{STATION_LABELS[station]}</h2>
        <button className="close" onClick={onClose} aria-label="Close">×</button>
      </header>
      {error && <p className="error">{error}</p>}
      <dl className="stats">
        <dt>Queued</dt>
        <dd>{stats ? stats.queued : "…"}</dd>
        <dt>Active</dt>
        <dd>{stats ? stats.active : "…"}</dd>
        <dt>Avg time</dt>
        <dd>{stats ? duration(stats.avgDurationMs) : "…"}</dd>
        <dt>Retry rate</dt>
        <dd>{stats ? pct(stats.retryRate) : "…"}</dd>
        <dt>Cost</dt>
        <dd>{stats ? usd(stats.costUsd) : "…"}</dd>
      </dl>
      <h3>On this machine now</h3>
      {here.length === 0 ? (
        <p className="muted">Nothing here.</p>
      ) : (
        <ul className="list">
          {here.map((c) => (
            <li key={c.id}>
              <button className="link" onClick={() => onJob(c.id)}>
                #{c.job.ticket_number}
              </button>{" "}
              <span className={`pill ${c.status}`}>{stateLabel(c.job.state)}</span> <span className="muted">{c.job.project_id}</span>
            </li>
          ))}
        </ul>
      )}
    </aside>
  );
}
