import { useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { emitTo, listen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-shell";
import { issueUrl, reviewUrl, webUrl, type FloorSnapshot, type JobDetail } from "../src/floor.js";
import { desc, factories, steps, type Ticket } from "./model.js";
import { makeScene } from "./scene.js";
import "./style.css";

type Scene = Awaited<ReturnType<typeof makeScene>>;
type Panel = "search" | "alerts" | "tickets" | "detail" | null;
const paths = {
  search: "M18 10a8 8 0 1 1-16 0 8 8 0 1 1 16 0 M16 16l6 6",
  fit: "M9 3H3v6m12-6h6v6M3 15v6h6m12-6v6h-6",
  plus: "M4 12h16M12 4v16",
  minus: "M4 12h16",
  close: "M5 5l14 14m0-14L5 19",
  back: "M21 12H3m7-7-7 7 7 7",
  down: "M5 8l7 7 7-7",
};
function Icon({ name }: { name: keyof typeof paths }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      width="18"
      height="18"
      aria-hidden="true"
    >
      <path d={paths[name]} />
    </svg>
  );
}
function Tool({ icon, label, action }: { icon: keyof typeof paths; label: string; action: () => void }) {
  return (
    <button className="icon" title={label} aria-label={label} onClick={action}>
      <Icon name={icon} />
    </button>
  );
}
function External({ url, label, primary }: { url?: string; label: string; primary?: boolean }) {
  const [failed, setFailed] = useState(false);
  const target = url && webUrl(url);
  if (!target) return null;
  return (
    <button
      className={primary ? "primary wide" : "ghost"}
      title={target}
      onClick={() => {
        setFailed(false);
        void open(target).catch(() => setFailed(true));
      }}
    >
      {failed ? "Retry opening browser" : label} ↗
    </button>
  );
}
const instructions = new Map([
  ["awaiting_reply", "Reply to the agent’s questions in the issue."],
  [
    "awaiting_approval",
    "Read the specification on the issue. Comment /approve-spec to accept it or /revise with your changes.",
  ],
  [
    "awaiting_plan_approval",
    "Review the plan on the issue. Comment /approve-plan to accept it or /replan with your changes.",
  ],
  [
    "awaiting_repro_confirmation",
    "Check the reproduction steps on the issue. Comment /confirm-repro to confirm or /revise with corrections.",
  ],
  ["awaiting_release", "Check the feature behind its flag. An approver can comment /release on the issue when ready."],
  ["in_review", "Review the proposed changes and leave feedback on the change request."],
  ["escalated", "Check the failure on the issue. An approver can comment /retry once the problem is resolved."],
]);

function WorkOrder({ t, detail }: { t: Ticket; detail?: JobDetail }) {
  const { job, repo, line } = t;
  const issue = issueUrl(repo.project, detail?.issue ?? t.num);
  const review = reviewUrl(repo.project, job.cr_url);
  const forge = repo.project?.forge === "gitlab" ? "GitLab" : "GitHub";
  const updated = job.updated_at && new Date(job.updated_at);
  return (
    <>
      <h2>
        #{t.num} &nbsp;{t.title}
      </h2>
      <p className="sub">
        {repo.project?.repo || repo.name} · {line.name}
      </p>
      <div className="trail">
        {steps.map((s, i) => (
          <span key={s} className={i === t.stage ? "amber" : ""}>
            {s}
          </span>
        ))}
      </div>
      <h3 className={t.wait ? "amber" : ""}>{desc(t)}</h3>
      {instructions.has(job.state) && <p>{instructions.get(job.state)}</p>}
      {job.escalation_reason && <p>{job.escalation_reason}</p>}
      {job.reason && <p>{job.reason}</p>}
      {detail?.note && <p className="note">{detail.note}</p>}
      {detail?.activity && <p>Last activity · {detail.activity}</p>}
      <dl>
        {detail?.branch && (
          <div className="row">
            <dt>Branch</dt>
            <dd>{detail.branch}</dd>
          </div>
        )}
        {job.repair_attempts !== undefined && (
          <div className="row">
            <dt>Repair attempts</dt>
            <dd>{job.repair_attempts}</dd>
          </div>
        )}
        {updated && Number.isFinite(updated.valueOf()) && (
          <div className="row">
            <dt>Updated</dt>
            <dd>{updated.toLocaleString()}</dd>
          </div>
        )}
      </dl>
      {detail?.unavailable && <p className="sub">Only the job summary is available.</p>}
      <External url={review} primary label={forge === "GitLab" ? "Open merge request" : "Open pull request"} />
      <External url={issue} primary={!review} label={"Open " + forge + " issue #" + (detail?.issue ?? t.num)} />
    </>
  );
}

function Runner({ data }: { data?: FloorSnapshot }) {
  const [error, setError] = useState(false);
  if (!data) return <span className="sub">Waiting for runner status…</span>;
  if (data.status === "live") return <span className="sub">No open tickets.</span>;
  if (data.status === "unavailable") return <span className="sub">Waiting for job access…</span>;
  if (data.runner === "missing-cli")
    return (
      <>
        <span className="sub">Codeplant CLI unavailable. Set its path in Settings.</span>
        <button className="primary" onClick={() => void emitTo("main", "floor-settings")}>
          Settings…
        </button>
      </>
    );
  if (data.runner === "missing-config") return <span className="sub">Finish setting up Codeplant to start the runner.</span>;
  if (data.runner === "stopping") return <span className="sub">Stopping runner…</span>;
  const starting = data.runner === "starting" || data.runner === "running-owned";
  return (
    <>
      <span role="status" className="sub">
        {error
          ? "Couldn’t reach the menu bar."
          : starting
            ? "Waiting for the local runner…"
            : data.runner === "failed"
              ? "Runner didn’t start. Check the CLI path and run codeplant doctor --offline."
              : "Start the local runner to process jobs across all configured repos."}
      </span>
      <button
        disabled={starting}
        className="primary"
        onClick={() => {
          setError(false);
          void emitTo("main", "floor-start").catch(() => setError(true));
        }}
      >
        {starting ? "Starting…" : data.runner === "failed" ? "Retry start" : "Start runner"}
      </button>
    </>
  );
}

const count = (n: number, word: string) => n + " " + word + (n === 1 ? "" : "s");

function App() {
  const host = useRef<HTMLDivElement>(null);
  const pins = useRef<HTMLDivElement>(null);
  const [scene, setScene] = useState<Scene>();
  const [data, setData] = useState<FloorSnapshot>();
  const [failure, setFailure] = useState("");
  const [repoId, setRepo] = useState<string | null>(null);
  const [ticketId, select] = useState<string | null>(null);
  const [focus, setFocus] = useState(() => new URLSearchParams(location.search).get("job"));
  const [panel, setPanel] = useState<Panel>(null);
  const [q, setQ] = useState("");
  const [eco, setEco] = useState(() => localStorage.getItem("eco") === "on");
  const [extra, setExtra] = useState<JobDetail>();
  const repos = useMemo(() => (data ? factories(data) : []), [data]);
  const tickets = useMemo(() => repos.flatMap((r) => r.tickets), [repos]);
  const alerts = tickets.filter((t) => t.wait);
  const r = repos.find((repo) => repo.id === repoId);
  const ticket = tickets.find((t) => t.id === ticketId);
  const detail = extra?.id === ticketId ? extra : undefined;
  const now = ticket ?? alerts[0] ?? tickets[0];
  const live = data?.status === "live";
  const ready = !!scene && !!repos.length;
  const show = (next: Panel) => {
    setQ("");
    setPanel(next);
  };
  function inspect(t: Ticket, expand = false) {
    select(t.id);
    scene?.goTicket(t);
    show(expand || !scene ? "detail" : null);
  }

  useEffect(() => {
    const listeners = Promise.all([
      listen<FloorSnapshot>("floor-data", ({ payload }) => setData(payload)),
      listen<string>("floor-focus", ({ payload }) => setFocus(payload)),
      listen<JobDetail>("floor-detail", ({ payload }) => setExtra(payload)),
    ]);
    void listeners.then(() => emitTo("main", "floor-ready")).catch(() => setFailure("Couldn’t connect to the menu bar."));
    return () => {
      void listeners.then((list) => list.forEach((f) => f()));
    };
  }, []);

  const hasRepos = repos.length > 0;
  useEffect(() => {
    if (!hasRepos) return;
    let disposed = false;
    let current: Scene | undefined;
    makeScene(host.current, pins.current, {
      status: (s: { repo: string | null }) => setRepo(s.repo),
      ticket: (t: Ticket | null) => select(t?.id ?? null),
    })
      .then((sc) => {
        if (disposed) return sc.destroy();
        current = sc;
        setScene(sc);
      })
      .catch(() => setFailure("Map unavailable. Use Find to inspect tickets."));
    return () => {
      disposed = true;
      current?.destroy();
      setScene(undefined);
      setRepo(null);
      select(null);
    };
  }, [hasRepos]);

  useEffect(() => {
    localStorage.setItem("eco", eco ? "on" : "off");
    scene?.setEco(eco);
  }, [scene, eco]);
  useEffect(() => {
    if (repos.length) scene?.setData(repos);
  }, [repos, scene]);
  useEffect(() => {
    if (!focus || !live || (!scene && !failure)) return;
    const target = tickets.find((t) => t.id === focus);
    if (target) inspect(target, true);
    else show("alerts");
    setFocus(null);
  }, [focus, tickets, scene, live, failure]);
  useEffect(() => {
    if (ticket) void emitTo("main", "floor-inspect", ticket.id);
    else if (panel === "detail") show(null);
  }, [ticket?.id, ticket?.job.updated_at, ticket?.job.state]);

  useEffect(() => {
    function keyboard(e: KeyboardEvent) {
      if (e.key === "Escape") {
        if (panel) show(null);
        else if (ticket) scene?.clear();
        else if (ready) scene.back();
        return;
      }
      if (e.target instanceof HTMLInputElement) return;
      if (e.key === "/" || (e.key === "k" && (e.ctrlKey || e.metaKey))) {
        e.preventDefault();
        show("search");
      }
      if (panel || !ready) return;
      if (e.key === "+" || e.key === "=") scene.zoom(1.38);
      if (e.key === "-") scene.zoom(1 / 1.38);
      if (e.key === "0") scene.fit();
    }
    window.addEventListener("keydown", keyboard);
    return () => window.removeEventListener("keydown", keyboard);
  }, [ready, scene, panel, ticket]);

  const search = q.trim().toLowerCase().replace(/^#/, "");
  const list = (panel === "alerts" ? alerts : panel === "tickets" && r ? r.tickets : tickets).filter((t) =>
    [t.title, t.num, t.repo.name, t.repo.project?.repo, t.line.name, desc(t)].join(" ").toLowerCase().includes(search),
  );
  const available = !!data && data.status !== "offline";
  const empty =
    failure ||
    (!data
      ? "Connecting to Codeplant…"
      : data.status === "unavailable"
        ? "Jobs unavailable. Check access in the classic dashboard."
        : !hasRepos
          ? "No repositories available."
          : !scene
            ? "Preparing the factory floor…"
            : "");
  return (
    <div className="app">
      <header>
        <span className="brand">
          <svg viewBox="0 0 42 27" width="32" fill="currentColor">
            <path d="M1 26V13L14 2v11L27 2v11L41 2v24z" />
          </svg>
          codeplant
        </span>
        <button className="picker ghost" onClick={() => show("search")}>
          {r?.name ?? "All repos"} <Icon name="down" />
        </button>
        <div className="spacer" />
        <span className={"signal " + (live ? "live" : "")}>{data?.status.toUpperCase() ?? "CONNECTING"}</span>
        <button className="ghost search" onClick={() => show("search")}>
          <Icon name="search" /> Find <kbd>/</kbd>
        </button>
        <button
          className="ghost"
          title="Reduce rendering resolution and motion"
          aria-pressed={eco}
          onClick={() => setEco(!eco)}
        >
          Eco
        </button>
        {available && <External url={data.server} label="Classic dashboard" />}
      </header>
      <div className="field">
        <div className="host" ref={host}>
          <div ref={pins} className="pins" />
        </div>
        {ready && (
          <>
            <div className="heading">
              {r && (
                <button className="return" onClick={() => scene.fit()}>
                  <Icon name="back" />
                  Factory map
                </button>
              )}
              <h1>{ticket ? ticket.line.name + " / " + steps[ticket.stage] : (r?.name ?? "Factory map")}</h1>
              <button className="total" onClick={() => show(r && live ? "tickets" : "search")}>
                {r ? count(r.lines.length, "line") : count(repos.length, "repo")}
                {live && "  ·  " + count(r ? r.tickets.length : tickets.length, "ticket")} <span>↗</span>
              </button>
            </div>
            <div className="tools">
              <Tool icon="minus" label="Zoom out (−)" action={() => scene.zoom(0.69)} />
              <Tool icon="plus" label="Zoom in (+)" action={() => scene.zoom(1.45)} />
              <Tool icon="fit" label="Show all (0)" action={() => scene.fit()} />
            </div>
            {!ticket && (
              <span className="help">
                Drag to pan &nbsp;·&nbsp; Scroll to zoom &nbsp;·&nbsp;{" "}
                {r ? (r.tickets.length ? "Select a crate" : "Select a line") : "Select a factory"}
              </span>
            )}
            {ticket && (
              <section className="peek">
                <div className="row">
                  <small>WORK ORDER &nbsp; / &nbsp; #{ticket.num}</small>
                  <Tool icon="close" label="Close work order" action={() => scene.clear()} />
                </div>
                <h2>{ticket.title}</h2>
                <p className={ticket.wait ? "amber" : ""}>{desc(ticket)}</p>
                <div className="split">
                  {ticket.repo.name} · {ticket.line.name}
                </div>
              </section>
            )}
          </>
        )}
        {empty && <div className="loading">{empty}</div>}
      </div>
      <footer>
        {live && (
          <button className={"tag" + (alerts.length ? "" : " quiet")} onClick={() => show("alerts")}>
            {alerts.length ? alerts.length + (alerts.length === 1 ? " NEEDS YOU" : " NEED YOU") : "ALL CLEAR"}
          </button>
        )}
        {now ? (
          <>
            <button className="target" onClick={() => inspect(now)}>
              <span>
                {now.repo.name} &nbsp;/&nbsp; #{now.num}
              </span>{" "}
              <b>{desc(now)}</b>
            </button>
            <button className="primary" onClick={() => inspect(now, true)}>
              Inspect ticket &nbsp;→
            </button>
          </>
        ) : (
          <Runner data={data} />
        )}
      </footer>
      {panel && (
        <div
          className="shade"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) show(null);
          }}
        >
          <aside role="dialog" aria-modal="true" aria-label="Factory controls">
            <div className="row">
              <small>CODEPLANT &nbsp; / &nbsp; FACTORY FLOOR</small>
              <Tool icon="close" label="Close" action={() => show(null)} />
            </div>
            {panel === "detail" && ticket ? (
              <WorkOrder t={ticket} detail={detail} />
            ) : (
              <>
                <h2>
                  {panel === "alerts"
                    ? "Needs your attention"
                    : panel === "tickets"
                      ? (r?.name ?? "Tickets")
                      : "Find on the floor"}
                </h2>
                <input
                  autoFocus
                  aria-label="Find tickets or repos"
                  placeholder="Repo, agent, ticket number or status"
                  value={q}
                  onChange={(e) => setQ(e.target.value)}
                />
                {panel === "search" && (
                  <div className="repogrid">
                    {repos
                      .filter((repo) => [repo.name, repo.project?.repo].join(" ").toLowerCase().includes(search))
                      .map((repo) => (
                        <button
                          key={repo.id}
                          disabled={!ready}
                          onClick={() => {
                            scene?.goRepo(repo);
                            show(null);
                          }}
                        >
                          {repo.name}
                          <span>{live ? repo.tickets.length : "↗"}</span>
                        </button>
                      ))}
                  </div>
                )}
                {list.map((t) => (
                  <button key={t.id} className="entry" onClick={() => inspect(t)}>
                    <div>
                      <b>
                        #{t.num} &nbsp; {t.title}
                      </b>
                      <small>
                        {t.repo.name} / {t.line.name}
                      </small>
                    </div>
                    <span className={t.wait ? "amber" : ""}>{desc(t)} ›</span>
                  </button>
                ))}
                {!list.length && (
                  <p className="sub">
                    {!live
                      ? "Connect to the runner to see jobs."
                      : search
                        ? "No matching tickets."
                        : panel === "alerts"
                          ? "You’re all caught up."
                          : "No open tickets."}
                  </p>
                )}
              </>
            )}
          </aside>
        </div>
      )}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
