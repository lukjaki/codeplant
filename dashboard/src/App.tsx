import { useEffect, useMemo, useState } from "react";
import { activityByJob, factoryLineText, floorBadges } from "./activity.ts";
import { api } from "./api.ts";
import { FloorOverlay, handoverSentence } from "./floor/FloorOverlay.tsx";
import { FloorView } from "./floor/FloorView.tsx";
import { usd } from "./format.ts";
import { alarmsOf, drawerKey, handoverOf, jobsOnFloor, priorityOf, shiftStart } from "./ops.ts";
import { JobPanel } from "./panels/JobPanel.tsx";
import { StationPanel } from "./panels/StationPanel.tsx";
import { ReplayBar } from "./ReplayBar.tsx";
import { restartBannerText } from "./format.ts";
import { currentFloor, enterReplay, exitReplay, start, useApp } from "./store.ts";
import { Meter, typing, useAcked, useNow } from "./ui.tsx";
import { Operations } from "./views/Operations.tsx";
import { LedgerView } from "./views/LedgerView.tsx";
import { PlanView } from "./views/PlanView.tsx";
import { planProjects } from "./plan.ts";
import type { Ledger, Station } from "./types.ts";

type Tab = "floor" | "ledger" | "plan";

export function App() {
  const auth = useApp((s) => s.auth);
  const me = useApp((s) => s.me);
  const projects = useApp((s) => s.projects);
  const mode = useApp((s) => s.mode);
  const connected = useApp((s) => s.connected);
  const replay = useApp((s) => s.replay);
  const error = useApp((s) => s.error);
  const restart = useApp((s) => restartBannerText(s.status));
  const activity = useApp((s) => s.activity);
  const floor = useApp(currentFloor);
  const [tab, setTab] = useState<Tab>("floor");
  const [ops, setOps] = useState(false);
  // The plan tab shows only for projects whose plan endpoint answers 200 (flag `production_plan`).
  const [plannable, setPlannable] = useState<string[]>([]);
  const [job, setJob] = useState<string | null>(null);
  const [station, setStation] = useState<Station | null>(null);
  const [acked, ack] = useAcked();
  const wallNow = useNow();
  // in replay, ages and the shift are measured on the replay clock
  const now = mode === "replay" && replay.time ? replay.time : wallNow;

  useEffect(() => {
    void start();
  }, []);

  const jobs = useMemo(() => jobsOnFloor(floor), [floor]);
  const jobActivity = useMemo(() => (activity ? activityByJob(activity) : undefined), [activity]);
  const badges = useMemo(() => floorBadges(jobActivity ?? new Map()), [jobActivity]);
  const alarms = useMemo(() => alarmsOf(jobs), [jobs]);
  const since = shiftStart(now);
  const shiftLabel = new Date(since).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const handover = useMemo(() => handoverOf(jobs, since), [jobs, since]);
  const running = jobs.filter((j) => priorityOf(j.state) === "running").length;
  const monthSpend = useMemo(() => {
    const d = new Date(now);
    const m0 = new Date(d.getFullYear(), d.getMonth(), 1).getTime();
    return jobs.filter((j) => Date.parse(j.updated_at) >= m0).reduce((a, j) => a + j.cost_usd, 0);
  }, [jobs, now]);
  const projectIds = projects.map((p) => p.id).join(",");
  useEffect(() => {
    let alive = true;
    void planProjects(projectIds ? projectIds.split(",") : [], api.plan).then((ids) => alive && setPlannable(ids));
    return () => {
      alive = false;
    };
  }, [projectIds]);
  const defects = useDefects(projects.map((p) => p.id).join(","));

  const openJob = (id: string) => {
    setStation(null);
    setJob(id);
  };
  const openStation = (s: Station) => {
    setJob(null);
    setStation(s);
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const action = drawerKey(
        { key: e.key, meta: e.metaKey, ctrl: e.ctrlKey, alt: e.altKey },
        { drawerOpen: ops, panelOpen: !!(job || station), typing: typing(e) },
      );
      if (action === "none") return;
      if (action !== "close-panel" && action !== "close-drawer") e.preventDefault();
      if (action === "toggle") setOps((o) => !o);
      else if (action === "open") setOps(true);
      else if (action === "ack") ack(alarms.filter((a) => a.priority === "p1").map((a) => a.key));
      else if (action === "close-panel") {
        setJob(null);
        setStation(null);
      } else setOps(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [alarms, ack, job, station, ops]);

  if (auth === "unauthorized") {
    return (
      <div className="signin">
        <div className="card">
          <h1>codeplant</h1>
          <p>Sign in to see the factory floor for the projects you can read.</p>
          <a className="btn-primary" href="/auth/login">
            Sign in with your forge
          </a>
        </div>
      </div>
    );
  }

  const repo = projects.length === 1 ? projects[0]!.repo : projects.length > 1 ? `${projects.length} projects` : "";

  return (
    <div className="app">
      <header className="top">
        <span className="brand">codeplant</span>
        {repo && <span className="me">{repo}</span>}
        {activity && (
          <span className={`factory-line${activity.factory.running ? "" : " warn"}`} role="status">
            {factoryLineText(activity.factory, new Date())}
          </span>
        )}
        <nav className="tabs" aria-label="Views">
          <button className={tab === "floor" && !ops ? "active" : ""} aria-current={tab === "floor" && !ops ? "page" : undefined} onClick={() => (setTab("floor"), setOps(false))}>
            Floor
          </button>
          <button className={ops ? "active" : ""} aria-expanded={ops} onClick={() => setOps((o) => !o)}>
            Operations<span className="kbd">O</span>
          </button>
          <button className={tab === "ledger" && !ops ? "active" : ""} aria-current={tab === "ledger" && !ops ? "page" : undefined} onClick={() => (setTab("ledger"), setOps(false))}>
            Ledger
          </button>
          {plannable.length > 0 && (
            <button className={tab === "plan" && !ops ? "active" : ""} aria-current={tab === "plan" && !ops ? "page" : undefined} onClick={() => (setTab("plan"), setOps(false))}>
              Plan
            </button>
          )}
        </nav>
        <div className="right">
          <Meter label="Spend · month" value={usd(monthSpend)} title="Agent cost of jobs active this month" />
          {defects && (
            <Meter
              label="Defects/PR"
              value={
                <>
                  {defects.factory.toFixed(2)} <span className="muted">vs {defects.human.toFixed(2)}</span>
                </>
              }
              fill={defects.factory / (Math.max(defects.factory, defects.human) * 1.6 || 1)}
              tick={defects.human / (Math.max(defects.factory, defects.human) * 1.6 || 1)}
              warn={defects.factory > defects.human}
              title="Factory defect rate against the human baseline (tick)"
            />
          )}
          <div className="mode">
            <button className={mode === "live" ? "active" : ""} onClick={() => mode !== "live" && exitReplay()}>
              <span className={`dot ${connected ? "on" : ""}`} />
              {connected ? "Live" : "Offline"}
            </button>
            <button className={mode === "replay" ? "active" : ""} onClick={() => mode !== "replay" && void enterReplay()}>
              Replay
            </button>
          </div>
          <span className="me">{me ? `${me.login} · ${me.role}` : ""}</span>
        </div>
      </header>
      {restart && (
        <div className="banner warn" role="status">
          {restart}
        </div>
      )}
      {error && <div className="banner">{error}</div>}
      {mode === "replay" && <ReplayBar r={replay} />}
      <main className="main">
        <div className="content">
          {tab === "floor" && (
            <FloorView
              badges={badges}
              floor={floor}
              sourceKey={mode}
              selectedJob={job}
              selectedStation={station}
              onJob={openJob}
              onStation={openStation}
              overlay={(fit) => (
                <FloorOverlay
                  jobs={jobs}
                  acked={acked}
                  onAck={ack}
                  onJob={openJob}
                  onOperations={() => setOps(true)}
                  onFit={fit}
                  handover={handover}
                  shiftLabel={shiftLabel}
                  running={running}
                  now={now}
                />
              )}
            />
          )}
          {tab === "ledger" && <LedgerView projects={projects} />}
          {tab === "plan" && plannable.length > 0 && <PlanView projectIds={plannable} jobs={jobs} />}
          {ops && (
            <>
              <div className="scrim" onClick={() => setOps(false)} />
              <Operations
                jobs={jobs}
                projects={projects}
                now={now}
                handover={handoverSentence(handover)}
                shiftLabel={shiftLabel}
                onClose={() => setOps(false)}
                onDetails={openJob}
                activity={jobActivity}
              />
            </>
          )}
        </div>
        {job && (
          <JobPanel key={job} jobId={job} summary={floor.crates[job]?.job} me={me} projects={projects} onClose={() => setJob(null)} activity={jobActivity?.get(job)} />
        )}
        {tab === "floor" && station && !job && (
          <StationPanel station={station} floor={floor} onJob={openJob} onClose={() => setStation(null)} />
        )}
      </main>
    </div>
  );
}

/** Factory vs human defect rate across the visible projects, weighted by merged PRs. */
function useDefects(projectKey: string): { factory: number; human: number } | null {
  const [ledgers, setLedgers] = useState<Ledger[]>([]);
  useEffect(() => {
    let alive = true;
    const ids = projectKey ? projectKey.split(",") : [];
    Promise.allSettled(ids.map((id) => api.ledger(id))).then((rs) => {
      if (alive) setLedgers(rs.flatMap((r) => (r.status === "fulfilled" ? [r.value] : [])));
    });
    return () => {
      alive = false;
    };
  }, [projectKey]);
  return useMemo(() => {
    const sum = { factory: { d: 0, m: 0 }, human: { d: 0, m: 0 } };
    for (const l of ledgers) for (const g of l.groups) (sum[g.group].d += g.defects), (sum[g.group].m += g.merged);
    if (sum.factory.m === 0 && sum.human.m === 0) return null;
    return { factory: sum.factory.m ? sum.factory.d / sum.factory.m : 0, human: sum.human.m ? sum.human.d / sum.human.m : 0 };
  }, [ledgers]);
}
