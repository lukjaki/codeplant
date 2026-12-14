import { join } from "node:path";
import { agentFor, type Config, type Project, type StationAgentKey } from "./config.js";
import { createDriver } from "./drivers/registry.js";
import type { AgentDriver } from "./drivers/types.js";
import { GitHubForge, resolveGitHubToken } from "./forge/github.js";
import { GitLabForge } from "./forge/gitlab.js";
import type { Forge } from "./forge/types.js";
import { HostSandbox } from "./sandbox/host.js";
import type { Sandbox } from "./sandbox/types.js";
import { EncryptedFileSecretProvider, EnvSecretProvider, type SecretProvider } from "./secrets.js";
import { SqliteStore } from "./store/sqlite.js";
import type { JobStore } from "./store/types.js";

/** Wiring shared by `run`, `serve` and the other CLI commands. */
export function secretProvider(config: Config): SecretProvider {
  if (config.secrets.provider === "env") return new EnvSecretProvider();
  const file = config.secrets.file ?? join(config.data_dir, "secrets.enc");
  // Without a master key, fall back to environment variables (local mode convenience).
  if (!process.env.CODEPLANT_MASTER_KEY) return new EnvSecretProvider();
  return new EncryptedFileSecretProvider(file);
}

export async function openStore(config: Config): Promise<JobStore> {
  if (config.database_url) {
    const { PostgresStore } = await import("./store/postgres.js");
    return PostgresStore.connect(config.database_url);
  }
  return new SqliteStore(join(config.data_dir, "codeplant.db"));
}

/** Forge clients per project; the token comes from the secret provider, else the local CLI login. */
export function forgeFactory(secrets: SecretProvider): {
  forge: (project: Project) => Forge;
  prepare: (projects: Project[]) => Promise<void>;
} {
  const tokens = new Map<string, string>();
  const cache = new Map<string, Forge>();
  return {
    async prepare(projects) {
      for (const p of projects) {
        const t = await secrets.get(p.id, p.token_secret);
        if (t) tokens.set(p.id, t);
      }
    },
    forge(project) {
      let forge = cache.get(project.id);
      if (forge) return forge;
      if (project.forge === "gitlab") {
        const token = tokens.get(project.id) ?? process.env.GITLAB_TOKEN;
        if (!token) throw new Error(`no GitLab token for ${project.id}: store secret "${project.token_secret}" or set GITLAB_TOKEN`);
        forge = new GitLabForge({ baseUrl: project.gitlab_base_url, project: project.repo, token });
      } else {
        forge = GitHubForge.fromToken(project.repo, tokens.get(project.id) ?? resolveGitHubToken());
      }
      cache.set(project.id, forge);
      return forge;
    },
  };
}

export function driverFactory(): (project: Project, station: StationAgentKey) => AgentDriver {
  const cache = new Map<string, AgentDriver>();
  return (project, station) => {
    const spec = agentFor(project, station);
    const key = JSON.stringify(spec);
    let d = cache.get(key);
    if (!d) {
      d = createDriver(spec);
      cache.set(key, d);
    }
    return d;
  };
}

export async function makeSandbox(config: Config): Promise<Sandbox> {
  if (config.sandbox === "docker") {
    const { DockerSandbox } = await import("./sandbox/docker.js");
    return new DockerSandbox({ defaultImage: config.docker_image, egressProxy: config.egress_proxy });
  }
  return new HostSandbox();
}
