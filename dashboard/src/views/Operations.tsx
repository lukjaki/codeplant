import { useEffect, useMemo, useRef, useState } from "react";
import { jobActivityText, type JobActivity } from "../activity.ts";
import { api } from "../api.ts";
import { stateLabel, ticketUrl, usd } from "../format.ts";
import { age, operationsOrder, priorityOf, stationLabel, statusText, yourMove, type Priority } from "../ops.ts";
import { SplitFlap } from "../ui.tsx";
import type { JobDetail, JobEvent, JobSummary, Project } from "../types.ts";

interface Props {
  jobs: JobSummary[];
  projects: Project[];
  now: number;
  handover: string;
  shiftLabel: string;
  onClose(): void;
  /** Open the full job panel (artifacts, events, operator actions). */
  onDetails(id: string): void;
  /** Job id → activity; only while the server has `factory_activity` on. */
  activity?: ReadonlyMap<string, JobActivity>;
}

/** How many finished jobs to keep at the bottom of the board. */
const DONE_SHOWN = 8;

/**
 * The Operations drawer: every job, sorted by who must act (P1 tripped, P2 waiting on you,
 * running, queued, done), then oldest first. j/k move, Enter expands in place, o opens the ticket.
 */
export function Operations({ jobs, projects, now, handover, shiftLabel, onClose, onDetails, activity }: Props) {
  const [filter, setFilter] = useState("");
  const [selId, setSelId] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [titles, setTitles] = useState<Record<string, string>>({});
  const board = useRef<HTMLDivElement>(null);

  const rows = useMemo(() => {
    const f = filter.trim().toLowerCase();
    const sorted = operationsOrder(jobs);
    const active = sorted.filter((j) => priorityOf(j.state) !== "done");
    const done = sorted.filter((j) => priorityOf(j.state) === "done").slice(0, f ? undefined : DONE_SHOWN);
    const all = [...active, ...done];
    if (!f) return all;
    return all.filter((j) => `#${j.ticket_number} ${titles[j.id] ?? ""} ${j.project_id} ${j.state}`.toLowerCase().includes(f));
  }, [jobs, filter, titles]);

  // Titles live on the job detail only; fetch them for the jobs still on the line.
  useEffect(() => {
    let alive = true;
    const missing = rows.filter((j) => priorityOf(j.state) !== "done" && titles[j.id] === undefined).slice(0, 40);
    void (async () => {
      for (const j of missing) {
        try {
          const d = await api.job(j.id);
          const t = typeof d.job["title"] === "string" ? (d.job["title"] as string) : "";
          if (!alive) return;
          setTitles((s) => ({ ...s, [j.id]: t }));
        } catch {
          if (!alive) return;
          setTitles((s) => ({ ...s, [j.id]: "" }));
        }
      }
    })();
    return () => {
      alive = false;
    };
  }, [rows.map((r) => r.id).join(",")]);

  useEffect(() => {
    board.current?.focus();
  }, []);

  // follow the job, not the row index: the board re-sorts as live events arrive
  const found = selId ? rows.findIndex((r) => r.id === selId) : -1;
  const at = found >= 0 ? found : 0;
  const current = rows[at];

  useEffect(() => {
    board.current?.querySelector<HTMLElement>(`[data-row="${at}"]`)?.scrollIntoView({ block: "nearest" });
  }, [at]);

  const onKey = (e: React.KeyboardEvent) => {
    if (e.target instanceof HTMLInputElement) return;
    if (e.key === "j" || e.key === "ArrowDown") {
      e.preventDefault();
      setSelId(rows[Math.min(rows.length - 1, at + 1)]?.id ?? null);
    } else if (e.key === "k" || e.key === "ArrowUp") {
      e.preventDefault();
      setSelId(rows[Math.max(0, at - 1)]?.id ?? null);
    } else if (e.key === "Enter" && current) {
      e.preventDefault();
      setExpanded(expanded === current.id ? null : current.id);
    } else if (e.key === "o" && current) {
      const url = ticketUrl(projects.find((p) => p.id === current.project_id), current.ticket_number);
      if (url) window.open(url, "_blank", "noopener");
    }
  };

  let lastGroup: Priority | null = null;

  return (
    <section className="drawer" aria-label="Operations" role="dialog">
      <div className="drawer-head">
        <h2>Operations</h2>
        <span className="label">sorted by who needs to act, then age</span>
        <input placeholder="Filter…" value={filter} onChange={(e) => setFilter(e.target.value)} aria-label="Filter jobs" />
        <button className="btn-quiet" onClick={onClose}>
          Back to floor <span className="kbd">esc</span>
        </button>
      </div>
      <div className="board" ref={board} tabIndex={0} onKeyDown={onKey} role="grid" aria-label="Jobs">
        <div className="board-cols label" role="row">
          <span>Job</span>
          <span>Ticket</span>
          <span>Station</span>
          <span>Status</span>
          <span>Age</span>
          <span>Your move</span>
          <span className="right">Cost</span>
        </div>
        {rows.length === 0 && <p className="muted pad">No jobs{filter ? " match" : " yet"}.</p>}
        {rows.map((j, i) => {
          const p = priorityOf(j.state);
          const group = p === "done" ? "done" : null;
          const header = group && lastGroup !== "done" ? <div className="group label">Shipped and closed</div> : null;
          lastGroup = p;
          const move = yourMove(j);
          const act = activity?.get(j.id);
          const title = titles[j.id] || describe(j);
          const url = ticketUrl(projects.find((x) => x.id === j.project_id), j.ticket_number);
          return (
            <div key={j.id}>
              {header}
              <div
                className={`job-row ${p}${i === at ? " selected" : ""}`}
                data-row={i}
                role="row"
                aria-selected={i === at}
                onClick={() => {
                  setSelId(j.id);
                  setExpanded(expanded === j.id ? null : j.id);
                }}
              >
                <SplitFlap value={String(j.ticket_number)} small label={`Job ${j.ticket_number}`} />
                <span className="title" title={title}>
                  {title}
                </span>
                <span className="station">{stationLabel(j)}</span>
                <span className="status">
                  {statusText(j)}
                  {act && <span className={`activity ${act.activity}`}>{jobActivityText(act)}</span>}
                </span>
                <span className="age">{p === "done" ? "" : age(j.updated_at, now)}</span>
                <span className="move">
                  {move && url ? (
                    <a href={url} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()}>
                      {move} ↗
                    </a>
                  ) : (
                    (move ?? "")
                  )}
                </span>
                <span className="cost">{usd(j.cost_usd)}</span>
              </div>
              {expanded === j.id && <Expanded job={j} url={url} onDetails={() => onDetails(j.id)} />}
            </div>
          );
        })}
      </div>
      <div className="drawer-foot">
        <span className="label">Since {shiftLabel}</span>
        <span>{handover}</span>
        <span className="kbd">j/k · ↵ expand · o open</span>
      </div>
    </section>
  );
}

/** One-line description when the ticket title is not available. */
function describe(j: JobSummary): string {
  if (j.state === "escalated") return j.escalation_reason ?? "Escalated";
  const kind = j.work_type === "bug" ? "Bug" : j.work_type === "feature" ? "Feature" : "Ticket";
  return `${kind} · ${stateLabel(j.state)}${j.parent_job_id ? " · split part" : ""}`;
}

function Expanded({ job, url, onDetails }: { job: JobSummary; url: string | null; onDetails(): void }) {
  const [detail, setDetail] = useState<JobDetail | null>(null);
  useEffect(() => {
    let alive = true;
    api.job(job.id).then((d) => alive && setDetail(d), () => {});
    return () => {
      alive = false;
    };
  }, [job.id, job.updated_at]);

  const verify = detail ? lastOf(detail.events, "verify") : null;
  const reviews = detail ? detail.events.filter((e) => e.type === "review").slice(-3) : [];
  const recent = detail ? detail.events.slice(-4).reverse() : [];
  const p = priorityOf(job.state);

  return (
    <div className="expand">
      <div className="facts">
        {p === "p1" && <div className="callout p1">Tripped: {job.escalation_reason ?? "escalated"}. Decide on the ticket: /retry, /replan or /abandon.</div>}
        {p === "p2" && <div className="callout p2">Waiting on you: {yourMove(job)}.</div>}
        {p === "running" && <div className="callout ok">On the line at {stationLabel(job)}. Nothing needed from you.</div>}
        <span className="mono small muted">
          {job.work_type ?? "ticket"} · {job.repair_attempts} {job.repair_attempts === 1 ? "repair" : "repairs"} · {usd(job.cost_usd)} · {job.project_id}
        </span>
        <div className="links">
          {url && (
            <a href={url} target="_blank" rel="noreferrer">
              Open issue ↗
            </a>
          )}
          {job.cr_url && (
            <a href={job.cr_url} target="_blank" rel="noreferrer">
              Pull request ↗
            </a>
          )}
          <button className="link" onClick={onDetails}>
            Details, artifacts and actions
          </button>
        </div>
      </div>
      <div className="gates">
        <div className="row label">
          <span>Last verify · no LLM</span>
        </div>
        {!detail ? (
          <span className="muted">Loading…</span>
        ) : verify ? (
          <div className="row">
            <span>result</span>
            <span>{String(verify.data["result"] ?? "—")}</span>
          </div>
        ) : (
          <span className="muted">Not reached</span>
        )}
        {reviews.map((r) => (
          <div className="row" key={r.seq}>
            <span>review · {String(r.data["lens"])}</span>
            <span>{String(r.data["blocking"])} blocking</span>
          </div>
        ))}
        {recent.length > 0 && <div className="row label" style={{ marginTop: 6 }}><span>Latest</span></div>}
        {recent.map((e) => (
          <div className="row muted" key={e.seq}>
            <span>{new Date(e.ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span>
            <span>{e.type === "state" ? `→ ${stateLabel(String(e.data["to"]))}` : e.type}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

function lastOf(events: JobEvent[], type: string): JobEvent | null {
  for (let i = events.length - 1; i >= 0; i--) if (events[i]!.type === type) return events[i]!;
  return null;
}
