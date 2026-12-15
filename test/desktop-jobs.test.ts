import { beforeEach, describe, expect, it } from "vitest";
import { applyJobUpdate, fetchJobs, isActive, isWaiting, type JobInfo, waitingCount } from "../desktop/src/jobs.js";
import { setFlag } from "../src/flags.js";
import { FakeHttp } from "./desktop-fakes.js";

const ADDRESS = { host: "127.0.0.1", port: 7420 };

const job = (id: string, project_id: string, state: string, ticket_number = 1): JobInfo => ({ id, project_id, ticket_number, state });

const JOBS: JobInfo[] = [
  job("a-1", "alpha", "awaiting_reply"),
  job("a-2", "alpha", "implementing", 2),
  job("b-1", "beta", "awaiting_plan_approval"),
  job("b-2", "beta", "in_review", 2),
  job("c-1", "gamma", "awaiting_release"),
  job("c-2", "gamma", "escalated", 2),
  job("c-3", "gamma", "merged", 3),
];

describe("desktop jobs", () => {
  beforeEach(() => setFlag("desktop_app", true));

  it("AC-7 counts jobs whose state starts with awaiting_ over several projects", () => {
    expect(waitingCount(JOBS)).toBe(3);
    expect(waitingCount([])).toBe(0);
    expect(isWaiting("awaiting_approval")).toBe(true);
    expect(isWaiting("in_review")).toBe(false);
  });

  it("AC-7 the count follows a job_event update from the stream", () => {
    let jobs = applyJobUpdate(JOBS, { event: { kind: "transition" }, job: { ...job("a-2", "alpha", "awaiting_approval", 2), cost_usd: 1 } });
    expect(waitingCount(jobs)).toBe(4);
    expect(jobs.find((j) => j.id === "a-2")).toEqual(job("a-2", "alpha", "awaiting_approval", 2));
    jobs = applyJobUpdate(jobs, { event: {}, job: job("a-1", "alpha", "planning") });
    expect(waitingCount(jobs)).toBe(3);
    jobs = applyJobUpdate(jobs, { event: {}, job: job("d-1", "delta", "awaiting_reply") });
    expect(jobs).toHaveLength(JOBS.length + 1);
    expect(waitingCount(jobs)).toBe(4);
    expect(applyJobUpdate(jobs, { event: {}, job: null })).toEqual(jobs);
    expect(waitingCount(JOBS)).toBe(3);
  });

  it("AC-7 the count follows a job update given as a bare job", () => {
    const jobs = applyJobUpdate(JOBS, job("a-2", "alpha", "awaiting_approval", 2));
    expect(waitingCount(jobs)).toBe(4);
    expect(waitingCount(JOBS)).toBe(3);
    expect(applyJobUpdate(JOBS, { id: "x" })).toEqual(JOBS);
  });

  it("fetchJobs reads /api/jobs and drops malformed items", async () => {
    const http = new FakeHttp();
    http.jobs = { status: 200, body: [{ ...JOBS[0], work_type: "feature" }, { id: "x" }, null, JOBS[1]] };
    expect(await fetchJobs(http, ADDRESS)).toEqual([JOBS[0], JOBS[1]]);
    expect(http.urls).toEqual(["http://127.0.0.1:7420/api/jobs"]);
    http.jobs = { status: 200, body: { error: "nope" } };
    expect(await fetchJobs(http, ADDRESS)).toEqual([]);
    http.jobs = { status: 401, body: { error: "unauthorized" } };
    await expect(fetchJobs(http, ADDRESS)).rejects.toThrow(/401/);
  });

  it("isActive is false for waiting and final states and true for implementing", () => {
    expect(isActive("implementing")).toBe(true);
    expect(isActive("grilling")).toBe(true);
    expect(isActive("awaiting_reply")).toBe(false);
    expect(isActive("in_review")).toBe(false);
    expect(isActive("merged")).toBe(false);
    expect(isActive("abandoned")).toBe(false);
  });

  it("the jobs functions throw while desktop_app is off", async () => {
    setFlag("desktop_app", false);
    expect(() => waitingCount(JOBS)).toThrow(/desktop_app/);
    expect(() => isWaiting("awaiting_reply")).toThrow(/desktop_app/);
    expect(() => isActive("implementing")).toThrow(/desktop_app/);
    expect(() => applyJobUpdate(JOBS, {})).toThrow(/desktop_app/);
    await expect(fetchJobs(new FakeHttp(), ADDRESS)).rejects.toThrow(/desktop_app/);
  });
});
