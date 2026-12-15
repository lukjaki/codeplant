import type { Project } from "../config.js";

/** The web URL of a ticket, built from the project config alone (no forge call). */
export function ticketUrl(project: Pick<Project, "forge" | "repo" | "gitlab_base_url">, ticketNumber: number): string {
  if (project.forge === "gitlab") return `${project.gitlab_base_url.replace(/\/+$/, "")}/${project.repo}/-/issues/${ticketNumber}`;
  return `https://github.com/${project.repo}/issues/${ticketNumber}`;
}
