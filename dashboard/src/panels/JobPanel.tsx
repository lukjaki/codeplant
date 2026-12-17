import { useEffect, useState } from "react";
import { jobActivityText, jobRunText, type JobActivity } from "../activity.ts";
import { api } from "../api.ts";
import { canOperate } from "../auth.ts";
import { stateLabel, ticketPriorityText, ticketUrl, time, usd } from "../format.ts";
import { jobMenu, priorityOf, stationLabel, statusText, yourMove, type MenuItem } from "../ops.ts";
import { REPLAY_FROM, type JobDetail, type JobSummary, type Me, type Project, type ReplayFrom } from "../types.ts";

interface Props {
  jobId: string;
  /** Latest summary known to the floor (live or replay); refetches when it changes. */
  summary: JobSummary | undefined;
  me: Me | null;
  projects: Project[];
  onClose(): void;
  /** The job's activity; only while the server has `factory_activity` on. */
  activity?: JobActivity;
}

export function JobPanel({ jobId, summary, me, projects, onClose, activity }: Props) {
  const [detail, setDetail] = useState<JobDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [file, setFile] = useState<{ run: string; file: string; text: string | null } | null>(null);
  const [from, setFrom] = useState<ReplayFrom>("implement");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [menu, setMenu] = useState(false);
  const stamp = summary?.updated_at;

  useEffect(() => {
    let alive = true;
    api.job(jobId).then(
      (d) => alive && (setDetail(d), setError(null)),
      (e: unknown) => alive && setError(String(e)),
    );
    return () => {
      alive = false;
    };
  }, [jobId, stamp]);

  useEffect(() => {
    setFile(null);
    setNotice(null);
  }, [jobId]);

  const job: JobSummary | undefined = summary ?? detail?.job;
  const project = projects.find((p) => p.id === job?.project_id);
  const operate = job ? canOperate(me, job.project_id) : false;

  const openFile = (run: string, f: string) => {
    setFile({ run, file: f, text: null });
    api.runFile(jobId, run, f).then(
      (text) => setFile({ run, file: f, text }),
      (e: unknown) => setFile({ run, file: f, text: `Could not load: ${String(e)}` }),
    );
  };

  // Every menu action asks first; the API is called only after the operator confirms.
  const act = async (item: MenuItem) => {
    setMenu(false);
    if (item.disabled || !window.confirm(item.confirm)) return;
    setBusy(true);
    setNotice(null);
    try {
      if (item.action === "cancel") await api.cancel(jobId);
      else await api.replay(jobId, from);
      setNotice(item.action === "cancel" ? "Cancel requested." : `Replay from ${from} requested.`);
    } catch (e) {
      setNotice(`Failed: ${String(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const tUrl = job ? ticketUrl(project, job.ticket_number) : null;

  const p = job ? priorityOf(job.state) : "running";
  const ticketPriority = job ? ticketPriorityText(job) : null;
  const title = typeof detail?.job["title"] === "string" ? (detail.job["title"] as string) : null;

  return (
    <aside className="panel wide" aria-label={`Job ${job?.ticket_number ?? ""}`}>
      <header>
        <span className={`num ${p}`}>{job?.ticket_number ?? "…"}</span>
        <div className="head">
          <span className="label">
            {job ? `${job.work_type ?? "ticket"} · ${stationLabel(job)} · ${statusText(job)}` : "loading"}
          </span>
          <h2>{title ?? (job ? stateLabel(job.state) : "…")}</h2>
          <span className="me">{job?.project_id}</span>
        </div>
        <button className="close" onClick={onClose} aria-label="Close">
          ×
        </button>
      </header>
      {error && <p className="error">{error}</p>}
      {job && (
        <>
          {p === "p1" && (
            <div className="callout p1">
              Tripped: {job.escalation_reason ?? "escalated"}. Decide on the ticket: /retry, /replan or /abandon.
            </div>
          )}
          {p === "p2" && <div className="callout p2">Waiting on you: {yourMove(job)}.</div>}
          {p === "running" && <div className="callout ok">On the line at {stationLabel(job)}. Nothing needed from you.</div>}
          <div className="metrics">
            <div>
              <div className="v">{usd(job.cost_usd)}</div>
              <div className="k">cost</div>
            </div>
            <div>
              <div className="v">{job.repair_attempts}/3</div>
              <div className="k">repairs</div>
            </div>
            <div>
              <div className="v">{new Date(job.updated_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</div>
              <div className="k">updated</div>
            </div>
          </div>
          <dl className="stats">
            <dt>State</dt>
            <dd>
              <span className={`pill ${p}`}>{stateLabel(job.state)}</span>
              {ticketPriority && <span className="ticket-priority"> {ticketPriority}</span>}
            </dd>
            {activity && (
              <>
                <dt>Activity</dt>
                <dd className={`activity ${activity.activity}`}>{jobActivityText(activity)}</dd>
              </>
            )}
            {activity && jobRunText(activity) && (
              <>
                <dt>Run</dt>
                <dd className={`run-activity${activity.label ? ` ${activity.label}` : ""}`}>{jobRunText(activity)}</dd>
              </>
            )}
            {job.parent_job_id && (
              <>
                <dt>Split from</dt>
                <dd className="mono small">{job.parent_job_id}</dd>
              </>
            )}
            <dt>Created</dt>
            <dd>{time(job.created_at)}</dd>
          </dl>
          <p className="links">
            {tUrl && (
              <a className="btn-primary" href={tUrl} target="_blank" rel="noreferrer">
                Open issue ↗
              </a>
            )}
            {job.cr_url && (
              <a href={job.cr_url} target="_blank" rel="noreferrer">
                Pull request ↗
              </a>
            )}
          </p>
          {operate && (
            <div className="actions">
              <span className="replay-from">
                <label>
                  Replay from{" "}
                  <select value={from} onChange={(e) => setFrom(e.target.value as ReplayFrom)}>
                    {REPLAY_FROM.map((s) => (
                      <option key={s} value={s}>
                        {s}
                      </option>
                    ))}
                  </select>
                </label>
              </span>
              <span className="job-menu">
                <button aria-label="Job actions" aria-haspopup="menu" aria-expanded={menu} disabled={busy} onClick={() => setMenu((m) => !m)}>
                  ⋯
                </button>
                {menu && (
                  <span className="menu" role="menu">
                    {jobMenu(job, from).map((item) => (
                      <button key={item.action} role="menuitem" disabled={busy || item.disabled} onClick={() => void act(item)}>
                        {item.label}
                      </button>
                    ))}
                  </span>
                )}
              </span>
              {notice && <p className="muted small">{notice}</p>}
            </div>
          )}
        </>
      )}

      <h3>Artifact timeline</h3>
      {!detail ? (
        <p className="muted">Loading…</p>
      ) : detail.runs.length === 0 ? (
        <p className="muted">No runs yet.</p>
      ) : (
        <ol className="timeline">
          {detail.runs.map((r) => (
            <li key={r.run}>
              <strong>{r.run}</strong> <span className="muted small">{r.station}</span>
              <div className="files">
                {r.files.map((f) => (
                  <button
                    key={f}
                    className={`file ${file?.run === r.run && file.file === f ? "active" : ""}`}
                    onClick={() => openFile(r.run, f)}
                  >
                    {f}
                  </button>
                ))}
              </div>
            </li>
          ))}
        </ol>
      )}
      {file && (
        <div className="file-view">
          <div className="muted small">
            {file.run}/{file.file}
          </div>
          <pre>{file.text ?? "Loading…"}</pre>
        </div>
      )}

      <h3>Events</h3>
      {detail && (
        <ul className="events">
          {[...detail.events].reverse().map((e) => (
            <li key={e.seq}>
              <span className="t">{new Date(e.ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}</span>
              <span>
                <code>{e.type}</code> {eventText(e.type, e.data)}
              </span>
            </li>
          ))}
        </ul>
      )}
    </aside>
  );
}

function eventText(type: string, d: Record<string, unknown>): string {
  switch (type) {
    case "state":
      return `${stateLabel(String(d["from"]))} → ${stateLabel(String(d["to"]))}`;
    case "agent_run":
      return `${String(d["station"])} · ${String(d["driver"] ?? "")} · exit ${String(d["exitCode"])} · ${usd(Number(d["costUsd"] ?? 0))}`;
    case "verify":
      return String(d["result"]);
    case "review":
      return `${String(d["lens"])}: ${String(d["blocking"])} blocking, ${String(d["other"])} other`;
    case "escalated":
      return String(d["reason"] ?? "");
    case "split":
      return `→ ${(d["children"] as string[] | undefined)?.join(", ") ?? ""}`;
    case "merge_queue":
      return String(d["action"]);
    case "error":
      return String(d["message"] ?? "");
    default:
      return "";
  }
}
