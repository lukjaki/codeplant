import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Config } from "../config.js";

export type Role = "viewer" | "operator" | "admin";

export interface Session {
  login: string;
  /** Projects this user may see (forge read access, checked at login). */
  projects: string[];
  exp: number;
}

export interface Me {
  login: string;
  role: Role;
  operatorOf: string[];
  projects: string[];
}

const COOKIE = "codeplant_session";
const TTL_MS = 12 * 3600_000;

/** HMAC-signed session cookie: base64url(json).signature. No server-side session store needed. */
export class Sessions {
  constructor(private readonly secret: string) {}

  issue(login: string, projects: string[]): string {
    const body = Buffer.from(JSON.stringify({ login, projects, exp: Date.now() + TTL_MS } satisfies Session)).toString("base64url");
    return `${body}.${this.sign(body)}`;
  }

  read(cookieHeader: string | undefined): Session | null {
    const raw = parseCookies(cookieHeader)[COOKIE];
    if (!raw) return null;
    const [body, sig] = raw.split(".");
    if (!body || !sig) return null;
    const expected = Buffer.from(this.sign(body));
    const given = Buffer.from(sig);
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
    try {
      const s = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as Session;
      return s.exp > Date.now() ? s : null;
    } catch {
      return null;
    }
  }

  cookie(value: string, secure: boolean): string {
    return `${COOKIE}=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${TTL_MS / 1000}${secure ? "; Secure" : ""}`;
  }

  clear(): string {
    return `${COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`;
  }

  private sign(body: string): string {
    return createHmac("sha256", this.secret).update(body).digest("base64url");
  }
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export function roleOf(config: Config, login: string, projects: string[]): Me {
  if (config.server.admins.includes(login)) return { login, role: "admin", operatorOf: projects, projects };
  const operatorOf = Object.entries(config.server.operators)
    .filter(([pid, users]) => users.includes(login) && projects.includes(pid))
    .map(([pid]) => pid);
  return { login, role: operatorOf.length ? "operator" : "viewer", operatorOf, projects };
}

export function localAdmin(config: Config): Me {
  const projects = config.projects.map((p) => p.id);
  return { login: "local", role: "admin", operatorOf: projects, projects };
}

/** OAuth against the forge (ADR-0017). Returns the login and which configured repos they can read. */
export interface OAuthProvider {
  authorizeUrl(state: string, redirectUri: string): string;
  complete(code: string, redirectUri: string): Promise<{ login: string; canRead: (repo: string) => Promise<boolean> }>;
}

export function oauthProvider(config: Config, clientSecret: string, fetchImpl: typeof fetch = fetch): OAuthProvider | null {
  const o = config.server.oauth;
  if (!o) return null;
  if (o.provider === "github") {
    return {
      authorizeUrl: (state, redirect) =>
        `https://github.com/login/oauth/authorize?client_id=${encodeURIComponent(o.client_id)}&redirect_uri=${encodeURIComponent(redirect)}&scope=repo&state=${state}`,
      async complete(code, redirect) {
        const t = await fetchImpl("https://github.com/login/oauth/access_token", {
          method: "POST",
          headers: { accept: "application/json", "content-type": "application/json" },
          body: JSON.stringify({ client_id: o.client_id, client_secret: clientSecret, code, redirect_uri: redirect }),
        });
        const { access_token } = (await t.json()) as { access_token?: string };
        if (!access_token) throw new Error("OAuth exchange failed");
        const headers = { authorization: `Bearer ${access_token}`, accept: "application/vnd.github+json", "user-agent": "codeplant" };
        const me = (await (await fetchImpl("https://api.github.com/user", { headers })).json()) as { login: string };
        return { login: me.login, canRead: async (repo) => (await fetchImpl(`https://api.github.com/repos/${repo}`, { headers })).ok };
      },
    };
  }
  const base = o.gitlab_base_url.replace(/\/+$/, "");
  return {
    authorizeUrl: (state, redirect) =>
      `${base}/oauth/authorize?client_id=${encodeURIComponent(o.client_id)}&redirect_uri=${encodeURIComponent(redirect)}&response_type=code&scope=read_api&state=${state}`,
    async complete(code, redirect) {
      const t = await fetchImpl(`${base}/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ client_id: o.client_id, client_secret: clientSecret, code, grant_type: "authorization_code", redirect_uri: redirect }),
      });
      const { access_token } = (await t.json()) as { access_token?: string };
      if (!access_token) throw new Error("OAuth exchange failed");
      const headers = { authorization: `Bearer ${access_token}` };
      const me = (await (await fetchImpl(`${base}/api/v4/user`, { headers })).json()) as { username: string };
      return { login: me.username, canRead: async (repo) => (await fetchImpl(`${base}/api/v4/projects/${encodeURIComponent(repo)}`, { headers })).ok };
    },
  };
}

export function newState(): string {
  return randomBytes(16).toString("base64url");
}
