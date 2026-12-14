import { useMemo, useState } from "react";
import { stateLabel, time, usd } from "../format.ts";
import type { JobSummary } from "../types.ts";

type Key = "ticket_number" | "project_id" | "state" | "work_type" | "repair_attempts" | "cost_usd" | "updated_at" | "created_at";

const COLUMNS: { key: Key; label: string }[] = [
  { key: "ticket_number", label: "Ticket" },
  { key: "project_id", label: "Project" },
  { key: "state", label: "State" },
  { key: "work_type", label: "Type" },
  { key: "repair_attempts", label: "Repairs" },
  { key: "cost_usd", label: "Cost" },
  { key: "created_at", label: "Created" },
  { key: "updated_at", label: "Updated" },
];

export function sortJobs(jobs: JobSummary[], key: Key, dir: 1 | -1): JobSummary[] {
  return [...jobs].sort((a, b) => {
    const x = a[key] ?? "";
    const y = b[key] ?? "";
    const c = typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y));
    return c * dir || a.id.localeCompare(b.id);
  });
}

export function JobsTable({ jobs, onJob }: { jobs: JobSummary[]; onJob(id: string): void }) {
  const [key, setKey] = useState<Key>("updated_at");
  const [dir, setDir] = useState<1 | -1>(-1);
  const [filter, setFilter] = useState("");
  const rows = useMemo(() => {
    const f = filter.trim().toLowerCase();
    const list = f ? jobs.filter((j) => `${j.ticket_number} ${j.project_id} ${j.state} ${j.work_type ?? ""}`.toLowerCase().includes(f)) : jobs;
    return sortJobs(list, key, dir);
  }, [jobs, key, dir, filter]);

  const sortBy = (k: Key) => {
    if (k === key) setDir(dir === 1 ? -1 : 1);
    else {
      setKey(k);
      setDir(1);
    }
  };

  return (
    <div className="table-view">
      <div className="toolbar">
        <input placeholder="Filter jobs…" value={filter} onChange={(e) => setFilter(e.target.value)} />
        <span className="muted">{rows.length} jobs</span>
      </div>
      <table>
        <thead>
          <tr>
            {COLUMNS.map((c) => (
              <th key={c.key} aria-sort={c.key === key ? (dir === 1 ? "ascending" : "descending") : "none"}>
                <button onClick={() => sortBy(c.key)}>
                  {c.label} {c.key === key ? (dir === 1 ? "▲" : "▼") : ""}
                </button>
              </th>
            ))}
            <th>Change request</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((j) => (
            <tr key={j.id} onClick={() => onJob(j.id)}>
              <td>#{j.ticket_number}{j.parent_job_id ? <span className="muted small"> (split)</span> : null}</td>
              <td>{j.project_id}</td>
              <td>
                <span className={`pill s-${j.state}`}>{stateLabel(j.state)}</span>
              </td>
              <td>{j.work_type ?? "—"}</td>
              <td>{j.repair_attempts}</td>
              <td>{usd(j.cost_usd)}</td>
              <td className="small">{time(j.created_at)}</td>
              <td className="small">{time(j.updated_at)}</td>
              <td>
                {j.cr_url ? (
                  <a href={j.cr_url} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()}>
                    open ↗
                  </a>
                ) : (
                  "—"
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
