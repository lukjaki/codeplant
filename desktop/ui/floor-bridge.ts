import { emitTo, listen } from "@tauri-apps/api/event";
import { fetchDetail, floorProjects, type FloorSnapshot } from "../src/floor.js";
import type { ControllerOptions } from "../src/controller.js";
import type { Fs, Http } from "../src/ports.js";

/** Share the tray's poll. Re-read project metadata on open, reconnect or once a minute. */
export async function floorBridge(fs: Fs, http: Http, configFile: string): Promise<ControllerOptions["onJobs"]> {
  let latest: FloorSnapshot | undefined;
  let previous = "";
  let refreshAt = 0;
  let revision = 0;
  let visible = false;

  async function publish() {
    if (!latest || !visible) return;
    const current = ++revision;
    const { server, status } = latest;
    if (status !== "unavailable" && Date.now() >= refreshAt) {
      const [response, yaml] = await Promise.all([
        status === "live" ? http.getJson(server + "/api/projects").catch(() => undefined) : undefined,
        fs.readText(configFile).catch(() => ""),
      ]);
      if (current !== revision) return;
      if (response?.status === 200 || status === "offline") {
        latest.projects = floorProjects(response?.body, yaml, status === "offline");
        refreshAt = Date.now() + 60_000;
      }
    }
    const json = JSON.stringify(latest);
    if (json !== previous) {
      await emitTo("dashboard", "floor-data", latest);
      previous = json;
    }
  }

  await listen("floor-ready", () => {
    visible = true;
    previous = "";
    refreshAt = 0;
    void publish();
  });
  await listen("floor-closed", () => {
    visible = false;
    revision++;
  });
  await listen<string>("floor-inspect", async ({ payload }) => {
    if (!latest?.jobs.some((job) => job.id === payload) || payload === "." || payload === "..") return;
    const detail = await fetchDetail(http, latest.server, payload);
    if (visible && latest.jobs.some((job) => job.id === payload)) await emitTo("dashboard", "floor-detail", detail);
  });
  return (server, jobs, status, runner) => {
    if (server !== latest?.server || status !== latest.status) refreshAt = 0;
    const projects = latest?.server === server && status === latest.status ? latest.projects : [];
    latest = { server, status, jobs, projects, runner };
    void publish();
  };
}
