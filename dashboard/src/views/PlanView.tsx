import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { api } from "../api.ts";
import { chartModel, STAGE_LABELS, STAGES, type ChartBar } from "../plan.ts";
import { reorder, timeAt, windowFromDrag } from "../plan-edit.ts";
import type { BacklogIssue, JobSummary, PlanLayout, ProductionPlan } from "../types.ts";

/** A refused order change: the connected items to move together, and the job they go before. */
interface Refusal {
  error: string;
  connected: string[];
  before: string | null;
}

/**
 * The production plan chart (flag `production_plan`): rows, bars, windows and the concurrency band.
 * Operators drag bars to reorder, pin bars, drag window edges, and use 'Start now' and 'Extend tonight'.
 * Each change goes to the server, and then the view reads the layout again.
 */
export function PlanView({ projectIds, jobs }: { projectIds: string[]; jobs: JobSummary[] }) {
  const [project, setProject] = useState(projectIds[0] ?? "");
  const [layout, setLayout] = useState<PlanLayout | string | null>(null);
  const [plan, setPlan] = useState<ProductionPlan | null>(null);
  const [version, setVersion] = useState(0);
  const [dragged, setDragged] = useState<string | null>(null);
  const [backlog, setBacklog] = useState<BacklogIssue[] | string | null>(null);
  const [draggedIssue, setDraggedIssue] = useState<number | null>(null);
  const [refusal, setRefusal] = useState<Refusal | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [extendTo, setExtendTo] = useState("08:00");
  const grid = useRef<HTMLDivElement>(null);
  // Fetch the layout again only when a job changes state, not on every event.
  const states = jobs.map((j) => `${j.id}:${j.state}`).join(",");

  useEffect(() => {
    if (!project) return;
    let alive = true;
    api.planLayout(project).then(
      (l) => alive && setLayout(l),
      (e: unknown) => alive && setLayout(String(e)),
    );
    api.plan(project).then(
      (p) => alive && setPlan(p.plan),
      () => alive && setPlan(null),
    );
    api.planBacklog(project).then(
      (b) => alive && setBacklog(b),
      (e: unknown) => alive && setBacklog(String(e)),
    );
    return () => {
      alive = false;
    };
  }, [project, states, version]);

  /** Send one change to the server, then read the layout again. */
  const change = async (send: () => Promise<unknown>) => {
    setNotice(null);
    try {
      await send();
    } catch (e) {
      setNotice(String(e));
    }
    setVersion((v) => v + 1);
  };

  const dropOn = async (beforeId: string | null) => {
    const issue = draggedIssue;
    setDraggedIssue(null);
    if (issue !== null) {
      await change(() => api.planBacklogAdd(project, issue, beforeId));
      return;
    }
    const id = dragged;
    setDragged(null);
    if (!id || !plan || id === beforeId) return;
    const order = reorder(plan.order, id, beforeId);
    setRefusal(null);
    await change(async () => {
      const r = await api.planOrder(project, order);
      if (!r.ok) setRefusal({ error: r.error, connected: r.connected, before: beforeId });
    });
  };

  const moveTogether = async (r: Refusal) => {
    setRefusal(null);
    const before = r.before !== null && r.connected.includes(r.before) ? null : r.before;
    await change(() => api.planMove(project, r.connected, before));
  };

  /** Drag a window edge: follow the pointer, and on release send the new window. */
  const dragEdge = (edge: "start" | "end") => (down: ReactPointerEvent<HTMLElement>) => {
    down.preventDefault();
    const win = plan?.window;
    const rect = grid.current?.getBoundingClientRect();
    if (!win || !rect || !model) return;
    const up = (e: PointerEvent) => {
      window.removeEventListener("pointerup", up);
      const time = timeAt((e.clientX - rect.left) / Math.max(1, rect.width), model.from, model.to);
      void change(() => api.planWindow(project, windowFromDrag(edge, time, win, typeof layout === "object" && layout ? layout.timezone : null)));
    };
    window.addEventListener("pointerup", up);
  };

  const model = useMemo(() => (layout && typeof layout !== "string" ? chartModel(layout, jobs) : null), [layout, jobs]);

  if (!projectIds.length) return <p className="muted pad">No production plan is available.</p>;
  const span = model ? Math.max(1, model.to - model.from) : 1;
  const x = (t: number) => `${(((t - (model?.from ?? 0)) / span) * 100).toFixed(3)}%`;
  const w = (a: number, b: number) => `${((Math.max(0, b - a) / span) * 100).toFixed(3)}%`;
  const time = (t: number) => new Date(t).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" });
  const bar = (b: ChartBar) => {
    const pin = plan?.pins[b.job_id];
    return (
    <div
      className={`plan-track${dragged && dragged !== b.job_id ? " drop-target" : ""}`}
      key={b.job_id}
      onDragOver={(e) => (dragged || draggedIssue !== null) && e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        void dropOn(b.job_id);
      }}
    >
      <span className="plan-label">
        <button
          type="button"
          className={`plan-pin${pin ? " pinned" : ""}`}
          title={pin ? `pinned to start at ${time(Date.parse(pin))}; click to clear the pin` : "pin to start at this time"}
          aria-label={pin ? `Clear the pin of ${b.label}` : `Pin ${b.label}`}
          onClick={() => void change(() => api.planPin(project, b.job_id, pin ? null : new Date(b.start).toISOString()))}
        >
          {pin ? "●" : "○"}
        </button>
        {b.label}
      </span>
      <div className="plan-lane">
        <div
          draggable
          onDragStart={(e) => {
            e.dataTransfer.setData("text/plain", b.job_id);
            setDragged(b.job_id);
          }}
          onDragEnd={() => setDragged(null)}
          className={`plan-bar plan-drag stage-${b.stage}${b.moved ? " moved" : ""}`}
          style={{ left: x(b.start), width: w(b.start, b.end_low) }}
          title={`${b.label} · ${STAGE_LABELS[b.stage]} · ${time(b.start)} · ${b.estimate}${b.moved ? " · moved" : ""}`}
        >
          {b.estimate}
          {b.moved && " · moved"}
        </div>
        <div className={`plan-range stage-${b.stage}`} style={{ left: x(b.end_low), width: w(b.end_low, b.end_high) }} />
      </div>
    </div>
    );
  };

  return (
    <div className="plan-view">
      <div className="plan-head">
        {projectIds.length > 1 && (
          <select aria-label="Project" value={project} onChange={(e) => setProject(e.target.value)}>
            {projectIds.map((id) => (
              <option key={id}>{id}</option>
            ))}
          </select>
        )}
        <ul className="plan-legend">
          {STAGES.map((s) => (
            <li key={s}>
              <span className={`plan-swatch stage-${s}`} /> {STAGE_LABELS[s]}
            </li>
          ))}
        </ul>
        <div className="plan-actions">
          <button type="button" onClick={() => void change(() => api.planStartNow(project))}>
            Start now
          </button>
          <input type="time" aria-label="Extend tonight until" value={extendTo} onChange={(e) => setExtendTo(e.target.value)} />
          <button type="button" onClick={() => void change(() => api.planExtend(project, extendTo))}>
            Extend tonight
          </button>
        </div>
      </div>
      {refusal && (
        <div className="plan-refusal" role="alert">
          <p>
            {refusal.error || "This order puts a part before a part it depends on."} Connected items: {refusal.connected.join(", ")}.
          </p>
          <button type="button" onClick={() => void moveTogether(refusal)}>
            Move together
          </button>
          <button type="button" onClick={() => setRefusal(null)}>
            Cancel
          </button>
        </div>
      )}
      {notice && <p className="plan-notice">{notice}</p>}
      {typeof layout === "string" && <p className="muted pad">{layout}</p>}
      <div className="plan-body">
      <aside
        className={`plan-backlog${dragged ? " drop-target" : ""}`}
        aria-label="Backlog"
        onDragOver={(e) => dragged && e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault();
          const id = dragged;
          setDragged(null);
          if (id) void change(() => api.planBacklogRemove(project, id));
        }}
      >
        <h3>Backlog</h3>
        {dragged && <p className="muted">Drop here to take {dragged} off the chart.</p>}
        {typeof backlog === "string" && <p className="muted">{backlog}</p>}
        {Array.isArray(backlog) && backlog.length === 0 && <p className="muted">No open issues without the label.</p>}
        {Array.isArray(backlog) && (
          <ul>
            {backlog.map((i) => (
              <li
                key={i.number}
                className="plan-backlog-item"
                draggable
                title="drag onto the chart to add this issue to the plan"
                onDragStart={(e) => {
                  e.dataTransfer.setData("text/plain", `#${i.number}`);
                  setDraggedIssue(i.number);
                }}
                onDragEnd={() => setDraggedIssue(null)}
              >
                <a href={i.url} target="_blank" rel="noreferrer">
                  #{i.number}
                </a>{" "}
                {i.title}
              </li>
            ))}
          </ul>
        )}
      </aside>
      {model && (
        <div className="plan-chart">
          <div className="plan-grid" ref={grid}>
            {model.windows.map((win) => (
              <div key={win.start} className="plan-window" style={{ left: x(win.start), width: w(win.start, win.end) }} title={`production window ${time(win.start)} – ${time(win.end)}`}>
                {plan?.window && (
                  <>
                    <span className="plan-edge start" title="drag to change the window start" onPointerDown={dragEdge("start")} />
                    <span className="plan-edge end" title="drag to change the window end" onPointerDown={dragEdge("end")} />
                  </>
                )}
              </div>
            ))}
            <div className="plan-now" style={{ left: x(model.now) }} />
          </div>
          {model.rows.map((row) => (
            <section className="plan-row" key={row.ticket}>
              <h3>{row.label}</h3>
              {row.bar && bar(row.bar)}
              {row.parts.length > 0 && <div className="plan-parts">{row.parts.map(bar)}</div>}
            </section>
          ))}
          <div className="plan-track">
            <span className="plan-label">
              slots {model.project_limit} · all {model.global_in_use}/{model.global_limit}
            </span>
            <div className="plan-lane plan-band">
              {model.band.map((s) => (
                <div key={s.start} className={`plan-slot${s.over ? " over" : ""}`} style={{ left: x(s.start), width: w(s.start, s.end) }} title={`${s.in_use} of ${model.project_limit} slots in use`}>
                  {s.in_use}
                </div>
              ))}
            </div>
          </div>
          {(dragged || draggedIssue !== null) && (
            <div className="plan-track drop-target" onDragOver={(e) => e.preventDefault()} onDrop={() => void dropOn(null)}>
              <span className="plan-label">drop here to move to the end</span>
            </div>
          )}
          {model.rows.length === 0 && <p className="muted pad">No jobs in the plan order.</p>}
        </div>
      )}
      </div>
    </div>
  );
}
