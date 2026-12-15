import { age, firstOut, type Alarm, type Handover } from "../ops.ts";
import { usd } from "../format.ts";
import { SplitFlap } from "../ui.tsx";

interface Props {
  alarms: Alarm[];
  acked: ReadonlySet<string>;
  onAck(keys: string[]): void;
  onJob(id: string): void;
  onOperations(): void;
  onFit(): void;
  handover: Handover;
  shiftLabel: string;
  running: number;
  now: number;
}

const MAX_TILES = 5;

/** HUD over the floor: counters (top left), alarm tiles (top right), handover, and the Operations bar. */
export function FloorOverlay({ alarms, acked, onAck, onJob, onOperations, onFit, handover, shiftLabel, running, now }: Props) {
  const p1 = alarms.filter((a) => a.priority === "p1").length;
  const p2 = alarms.length - p1;
  const first = firstOut(alarms, acked);
  const unacked = alarms.filter((a) => a.priority === "p1" && !acked.has(a.key));
  const shown = alarms.slice(0, MAX_TILES);

  return (
    <>
      <div className="overlay counters">
        <button className={`counter p2${p2 === 0 ? " zero" : ""}`} onClick={onOperations} aria-label={`${p2} waiting on you`}>
          <SplitFlap value={p2} label={`${p2} waiting on you`} />
          <span>
            Waiting
            <br />
            on you
          </span>
        </button>
        <button className={`counter p1${p1 === 0 ? " zero" : ""}`} onClick={onOperations} aria-label={`${p1} tripped`}>
          <SplitFlap value={p1} label={`${p1} tripped`} />
          <span>{p1 === 0 ? "Nothing tripped" : "Tripped"}</span>
        </button>
      </div>

      {alarms.length > 0 && (
        <section className="overlay alarm-rail" aria-label="Alarms">
          <span className="label">Alarms · priority, age</span>
          {shown.map((a) => {
            const isUnacked = a.priority === "p1" && !acked.has(a.key);
            return (
              <button
                key={a.key}
                className={`alarm ${a.priority}${isUnacked ? " unacked" : ""}`}
                onClick={() => {
                  onAck([a.key]);
                  onJob(a.jobId);
                }}
              >
                <span>
                  {a.priority.toUpperCase()} · {a.label} · #{a.ticket}
                </span>
                <span className="sub">
                  {age(a.since, now)} · {a.priority === "p2" || !isUnacked ? "acknowledged" : "not acked"}
                </span>
                {a.key === first && <span className="first-out">FIRST OUT</span>}
              </button>
            );
          })}
          {alarms.length > MAX_TILES && (
            <button className="link more" onClick={onOperations}>
              +{alarms.length - MAX_TILES} more in Operations
            </button>
          )}
          {unacked.length > 0 && (
            <button className="ack" onClick={() => onAck(unacked.map((a) => a.key))}>
              ACK ALL <span className="kbd">A</span>
            </button>
          )}
        </section>
      )}

      <section className="overlay handover" aria-label="Shift handover">
        <span className="label">Handover · since {shiftLabel}</span>
        <span>{handoverSentence(handover)}</span>
      </section>

      <div className="overlay floor-tools">
        <button onClick={onFit} title="Reset pan and zoom">
          Fit
        </button>
      </div>

      <button className="overlay ops-bar" onClick={onOperations} aria-label="Open Operations">
        {p2 > 0 && <span className="p2">{p2} waiting on you</span>}
        {p2 > 0 && <span className="sep">·</span>}
        {p1 > 0 && <span className="p1">{p1} tripped</span>}
        {p1 > 0 && <span className="sep">·</span>}
        <span>{running} on the line</span>
        <span className="btn-primary">
          Operations <span className="kbd">O</span>
        </span>
      </button>
    </>
  );
}

const list = (ns: number[]) => ns.map((n) => `#${n}`).join(", ");

export function handoverSentence(h: Handover): string {
  const parts: string[] = [];
  if (h.shipped.length) parts.push(`${list(h.shipped.slice(0, 4))}${h.shipped.length > 4 ? ` and ${h.shipped.length - 4} more` : ""} shipped.`);
  else parts.push("Nothing shipped yet.");
  if (h.tripped.length) parts.push(`${list(h.tripped.slice(0, 3))} ${h.tripped.length === 1 ? "is" : "are"} tripped.`);
  if (h.waiting) parts.push(`${h.waiting} ${h.waiting === 1 ? "job waits" : "jobs wait"} on you.`);
  if (h.repairs) parts.push(`${h.repairs} on the line after a repair.`);
  parts.push(`${usd(h.spentUsd)} on jobs touched this shift.`);
  return parts.join(" ");
}
