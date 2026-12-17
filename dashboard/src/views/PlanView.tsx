import { useEffect, useMemo, useState } from "react";
import { api } from "../api.ts";
import { chartModel, STAGE_LABELS, STAGES, type ChartBar } from "../plan.ts";
import type { JobSummary, PlanLayout } from "../types.ts";

/** The production plan chart (flag `production_plan`): read-only rows, bars, windows and the concurrency band. */
export function PlanView({ projectIds, jobs }: { projectIds: string[]; jobs: JobSummary[] }) {
  const [project, setProject] = useState(projectIds[0] ?? "");
  const [layout, setLayout] = useState<PlanLayout | string | null>(null);
  // Fetch the layout again only when a job changes state, not on every event.
  const states = jobs.map((j) => `${j.id}:${j.state}`).join(",");

  useEffect(() => {
    if (!project) return;
    let alive = true;
    setLayout(null);
    api.planLayout(project).then(
      (l) => alive && setLayout(l),
      (e: unknown) => alive && setLayout(String(e)),
    );
    return () => {
      alive = false;
    };
  }, [project, states]);

  const model = useMemo(() => (layout && typeof layout !== "string" ? chartModel(layout, jobs) : null), [layout, jobs]);

  if (!projectIds.length) return <p className="muted pad">No production plan is available.</p>;
  const span = model ? Math.max(1, model.to - model.from) : 1;
  const x = (t: number) => `${(((t - (model?.from ?? 0)) / span) * 100).toFixed(3)}%`;
  const w = (a: number, b: number) => `${((Math.max(0, b - a) / span) * 100).toFixed(3)}%`;
  const time = (t: number) => new Date(t).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" });
  const bar = (b: ChartBar) => (
    <div className="plan-track" key={b.job_id}>
      <span className="plan-label">{b.label}</span>
      <div className="plan-lane">
        <div
          className={`plan-bar stage-${b.stage}${b.moved ? " moved" : ""}`}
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
      </div>
      {typeof layout === "string" && <p className="muted pad">{layout}</p>}
      {model && (
        <div className="plan-chart">
          <div className="plan-grid">
            {model.windows.map((win) => (
              <div key={win.start} className="plan-window" style={{ left: x(win.start), width: w(win.start, win.end) }} title={`production window ${time(win.start)} – ${time(win.end)}`} />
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
          {model.rows.length === 0 && <p className="muted pad">No jobs in the plan order.</p>}
        </div>
      )}
    </div>
  );
}
