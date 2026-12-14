import { pause, play, seek, setSpeed, type ReplayState } from "./store.ts";
import { REPLAY_SPEEDS } from "./replay.ts";

export function ReplayBar({ r }: { r: ReplayState }) {
  if (r.loading) return <div className="replay-bar">Loading event history…</div>;
  if (r.events.length === 0) return <div className="replay-bar">No events to replay.</div>;
  return (
    <div className="replay-bar">
      <button onClick={() => (r.playing ? pause() : play())} aria-label={r.playing ? "Pause" : "Play"}>
        {r.playing ? "❚❚" : "▶"}
      </button>
      <select value={r.speed} onChange={(e) => setSpeed(Number(e.target.value))} aria-label="Speed">
        {REPLAY_SPEEDS.map((s) => (
          <option key={s} value={s}>
            {s}×
          </option>
        ))}
      </select>
      <input
        type="range"
        min={r.t0}
        max={r.t1}
        step={100}
        value={r.time}
        onChange={(e) => seek(Number(e.target.value))}
        aria-label="Replay time"
      />
      <span className="small mono">{new Date(r.time).toLocaleString()}</span>
      <span className="muted small">
        event {r.cursor.index}/{r.events.length}
      </span>
    </div>
  );
}
