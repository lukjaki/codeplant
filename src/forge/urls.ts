import type { Project } from "../config.js";

/** The web URL of a ticket, built from the project config alone (no forge call). */
export function ticketUrl(project: Pick<Project, "forge" | "repo" | "gitlab_base_url">, ticketNumber: number): string {
  if (project.forge === "gitlab") return `${project.gitlab_base_url.replace(/\/+$/, "")}/${project.repo}/-/issues/${ticketNumber}`;
  return `https://github.com/${project.repo}/issues/${ticketNumber}`;
}

/** The HTTPS clone URL of the repo. It never holds a token: git uses the user's credential helper. */
export function cloneUrl(project: Pick<Project, "forge" | "repo" | "gitlab_base_url">): string {
  if (project.forge === "gitlab") return `${project.gitlab_base_url.replace(/\/+$/, "")}/${project.repo}`;
  return `https://github.com/${project.repo}`;
}
