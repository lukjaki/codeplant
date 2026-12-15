import { type ServerAddress, serverUrl } from "./address.js";
import { requireDesktopApp } from "./flag.js";
import type { Http } from "./ports.js";

/** True only when GET /healthz answers 200 with { ok: true }. */
export async function probe(http: Http, address: ServerAddress): Promise<boolean> {
  requireDesktopApp();
  try {
    const r = await http.getJson(serverUrl(address, "/healthz"));
    const body = r.body;
    return r.status === 200 && typeof body === "object" && body !== null && "ok" in body && body.ok === true;
  } catch {
    return false;
  }
}
