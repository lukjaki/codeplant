import { useEffect, useMemo, useState } from "react";
import { FloorView } from "./floor/FloorView.tsx";
import { JobPanel } from "./panels/JobPanel.tsx";
import { StationPanel } from "./panels/StationPanel.tsx";
import { ReplayBar } from "./ReplayBar.tsx";
import { jobsOf } from "./reducer.ts";
import { currentFloor, enterReplay, exitReplay, start, useApp } from "./store.ts";
import { JobsTable } from "./views/JobsTable.tsx";
import { LedgerView } from "./views/LedgerView.tsx";
import type { Station } from "./types.ts";

type Tab = "floor" | "jobs" | "ledger";

export function App() {
  const auth = useApp((s) => s.auth);
  const me = useApp((s) => s.me);
  const projects = useApp((s) => s.projects);
  const mode = useApp((s) => s.mode);
  const connected = useApp((s) => s.connected);
  const replay = useApp((s) => s.replay);
  const error = useApp((s) => s.error);
  const floor = useApp(currentFloor);
  const [tab, setTab] = useState<Tab>("floor");
  const [job, setJob] = useState<string | null>(null);
  const [station, setStation] = useState<Station | null>(null);

  useEffect(() => {
    void start();
  }, []);

  const jobs = useMemo(() => jobsOf(floor), [floor]);

  if (auth === "unauthorized") {
    return (
      <div className="signin">
        <div className="card">
          <h1>codeplant</h1>
          <p>Sign in to see the factory floor for the projects you can read.</p>
          <a className="button primary" href="/auth/login">
            Sign in with your forge
          </a>
        </div>
      </div>
    );
  }

  const openJob = (id: string) => {
    setStation(null);
    setJob(id);
  };
  const openStation = (s: Station) => {
    setJob(null);
    setStation(s);
  };

  return (
    <div className="app">
      <header className="top">
        <span className="brand">codeplant</span>
        <nav className="tabs" role="tablist">
          {(["floor", "jobs", "ledger"] as const).map((t) => (
            <button key={t} role="tab" aria-selected={tab === t} className={tab === t ? "active" : ""} onClick={() => setTab(t)}>
              {t === "floor" ? "Floor" : t === "jobs" ? "Jobs" : "Ledger"}
            </button>
          ))}
        </nav>
        <div className="mode">
          <button className={mode === "live" ? "active" : ""} onClick={() => mode !== "live" && exitReplay()}>
            <span className={`dot ${connected ? "on" : ""}`} /> Live
          </button>
          <button className={mode === "replay" ? "active" : ""} onClick={() => mode !== "replay" && void enterReplay()}>
            Replay
          </button>
        </div>
        <span className="me muted small">{me ? `${me.login} · ${me.role}` : ""}</span>
      </header>
      {error && <div className="banner error">{error}</div>}
      {mode === "replay" && tab !== "ledger" && <ReplayBar r={replay} />}
      <main className="main">
        <div className="content">
          {tab === "floor" && (
            <FloorView
              floor={floor}
              sourceKey={mode}
              selectedJob={job}
              selectedStation={station}
              onJob={openJob}
              onStation={openStation}
            />
          )}
          {tab === "jobs" && <JobsTable jobs={jobs} onJob={openJob} />}
          {tab === "ledger" && <LedgerView projects={projects} />}
        </div>
        {tab !== "ledger" && job && (
          <JobPanel
            key={job}
            jobId={job}
            summary={floor.crates[job]?.job}
            me={me}
            projects={projects}
            onClose={() => setJob(null)}
          />
        )}
        {tab === "floor" && station && (
          <StationPanel station={station} floor={floor} onJob={openJob} onClose={() => setStation(null)} />
        )}
      </main>
    </div>
  );
}
