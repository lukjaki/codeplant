import { useEffect, useState } from "react";
import { api } from "../api.ts";
import { num, pct } from "../format.ts";
import type { Ledger, Project } from "../types.ts";

export function LedgerView({ projects }: { projects: Project[] }) {
  const [ledgers, setLedgers] = useState<Record<string, Ledger | string>>({});

  useEffect(() => {
    let alive = true;
    for (const p of projects) {
      api.ledger(p.id).then(
        (l) => alive && setLedgers((s) => ({ ...s, [p.id]: l })),
        (e: unknown) => alive && setLedgers((s) => ({ ...s, [p.id]: String(e) })),
      );
    }
    return () => {
      alive = false;
    };
  }, [projects]);

  if (projects.length === 0) return <p className="muted pad">No projects visible to you.</p>;

  return (
    <div className="ledger-view">
      {projects.map((p) => {
        const l = ledgers[p.id];
        return (
          <section key={p.id} className="card">
            <h2>
              {p.repo} <span className="muted small">{p.forge}</span>
            </h2>
            {l === undefined ? <p className="muted">Loading…</p> : typeof l === "string" ? <p className="error">{l}</p> : <LedgerCard ledger={l} />}
          </section>
        );
      })}
    </div>
  );
}

function Bars({ title, values }: { title: string; values: { label: string; value: number | null; cls: string }[] }) {
  const max = Math.max(0.0001, ...values.map((v) => v.value ?? 0));
  return (
    <div className="bars">
      <h4>{title}</h4>
      {values.map((v) => (
        <div className="bar-row" key={v.label}>
          <span className="bar-label">{v.label}</span>
          <span className="bar-track">
            <span className={`bar ${v.cls}`} style={{ width: `${((v.value ?? 0) / max) * 100}%` }} />
          </span>
          <span className="bar-value">{pct(v.value)}</span>
        </div>
      ))}
    </div>
  );
}

function LedgerCard({ ledger }: { ledger: Ledger }) {
  const g = (name: "human" | "factory") => ledger.groups.find((x) => x.group === name);
  const human = g("human");
  const factory = g("factory");
  const maxCause = Math.max(1, ...ledger.causes.map((c) => c.count));
  return (
    <div className="ledger">
      <div className="ledger-grid">
        <Bars
          title="Revert rate"
          values={[
            { label: "Human", value: human?.revertRate ?? null, cls: "human" },
            { label: "Factory", value: factory?.revertRate ?? null, cls: "factory" },
          ]}
        />
        <Bars
          title="Defect rate"
          values={[
            { label: "Human", value: human?.defectRate ?? null, cls: "human" },
            { label: "Factory", value: factory?.defectRate ?? null, cls: "factory" },
          ]}
        />
      </div>
      <table className="compact">
        <thead>
          <tr>
            <th />
            <th>Merged</th>
            <th>Reverted</th>
            <th>Defects</th>
          </tr>
        </thead>
        <tbody>
          {ledger.groups.map((x) => (
            <tr key={x.group}>
              <td>{x.group}</td>
              <td>{x.merged}</td>
              <td>{x.reverted}</td>
              <td>{x.defects}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="bars">
        <h4>Cause classes (factory defects)</h4>
        {ledger.causes.length === 0 && <p className="muted">—</p>}
        {ledger.causes.map((c) => (
          <div className="bar-row" key={c.cause}>
            <span className="bar-label">{c.cause}</span>
            <span className="bar-track">
              <span className="bar cause" style={{ width: `${(c.count / maxCause) * 100}%` }} />
            </span>
            <span className="bar-value">{c.count}</span>
          </div>
        ))}
      </div>
      <dl className="stats">
        <dt>Acceptance pass rate</dt>
        <dd>{pct(ledger.leading.acceptancePassRate)}</dd>
        <dt>Avg review rounds</dt>
        <dd>{num(ledger.leading.avgReviewRounds)}</dd>
      </dl>
    </div>
  );
}
