import { useEffect, useState } from "react";
import { api } from "../api.ts";
import { canOperate } from "../auth.ts";
import { stateLabel, ticketUrl, time, usd } from "../format.ts";
import { REPLAY_FROM, type JobDetail, type JobSummary, type Me, type Project, type ReplayFrom } from "../types.ts";

interface Props {
  jobId: string;
  /** Latest summary known to the floor (live or replay); refetches when it changes. */
  summary: JobSummary | undefined;
  me: Me | null;
  projects: Project[];
  onClose(): void;
}

export function JobPanel({ jobId, summary, me, projects, onClose }: Props) {
  const [detail, setDetail] = useState<JobDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [file, setFile] = useState<{ run: string; file: string; text: string | null } | null>(null);
  const [from, setFrom] = useState<ReplayFrom>("implement");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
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
  const terminal = job ? ["done", "merged", "abandoned", "declined"].includes(job.state) : true;

  const openFile = (run: string, f: string) => {
    setFile({ run, file: f, text: null });
    api.runFile(jobId, run, f).then(
      (text) => setFile({ run, file: f, text }),
      (e: unknown) => setFile({ run, file: f, text: `Could not load: ${String(e)}` }),
    );
  };

  const act = async (what: "cancel" | "replay") => {
    if (what === "cancel" && !window.confirm(`Cancel job #${job?.ticket_number}? It moves to abandoned.`)) return;
    setBusy(true);
    setNotice(null);
    try {
      if (what === "cancel") await api.cancel(jobId);
      else await api.replay(jobId, from);
      setNotice(what === "cancel" ? "Cancel requested." : `Replay from ${from} requested.`);
    } catch (e) {
      setNotice(`Failed: ${String(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const tUrl = job ? ticketUrl(project, job.ticket_number) : null;

  return (
    <aside className="panel wide">
      <header>
        <h2>
          #{job?.ticket_number ?? "…"} <span className="muted small">{job?.project_id}</span>
        </h2>
        <button className="close" onClick={onClose} aria-label="Close">×</button>
      </header>
      {error && <p className="error">{error}</p>}
      {job && (
        <>
          <dl className="stats">
            <dt>State</dt>
            <dd>
              <span className={`pill s-${job.state}`}>{stateLabel(job.state)}</span>
            </dd>
            <dt>Type</dt>
            <dd>{job.work_type ?? "—"}</dd>
            <dt>Repairs</dt>
            <dd>{job.repair_attempts}</dd>
            <dt>Cost</dt>
            <dd>{usd(job.cost_usd)}</dd>
            {job.parent_job_id && (
              <>
                <dt>Split from</dt>
                <dd>{job.parent_job_id}</dd>
              </>
            )}
            {job.escalation_reason && (
              <>
                <dt>Escalated</dt>
                <dd className="error">{job.escalation_reason}</dd>
              </>
            )}
            <dt>Updated</dt>
            <dd>{time(job.updated_at)}</dd>
          </dl>
          <p className="links">
            {tUrl && (
              <a href={tUrl} target="_blank" rel="noreferrer">
                Ticket ↗
              </a>
            )}
            {job.cr_url && (
              <a href={job.cr_url} target="_blank" rel="noreferrer">
                Change request ↗
              </a>
            )}
          </p>
          {operate && (
            <div className="actions">
              <button disabled={busy || terminal} onClick={() => void act("cancel")}>
                Cancel
              </button>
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
                <button disabled={busy} onClick={() => void act("replay")}>
                  Replay from…
                </button>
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
              <strong>{r.run}</strong> <span className="muted">{r.station}</span>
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
              <span className="muted small">{new Date(e.ts).toLocaleTimeString()}</span> <code>{e.type}</code>{" "}
              <span className="small">{eventText(e.type, e.data)}</span>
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
