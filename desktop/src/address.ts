import { parse } from "yaml";
import { requireDesktopApp } from "./flag.js";
import type { Fs } from "./ports.js";

export interface ServerAddress {
  host: string;
  port: number;
}

/** The CLI's own defaults for `server.host` and `server.port` (src/config.ts). */
export const DEFAULT_ADDRESS: Readonly<ServerAddress> = Object.freeze({ host: "127.0.0.1", port: 7420 });

/** Reads server.host and server.port from ~/.codeplant/config.yml; missing values give the CLI defaults. */
export async function readServerAddress(fs: Fs, configFile: string): Promise<ServerAddress> {
  requireDesktopApp();
  let doc: unknown = undefined;
  try {
    doc = parse(await fs.readText(configFile));
  } catch {
    return { ...DEFAULT_ADDRESS };
  }
  const server = isRecord(doc) && isRecord(doc.server) ? doc.server : {};
  const { host, port } = server;
  return {
    host: typeof host === "string" && host ? host : DEFAULT_ADDRESS.host,
    port: typeof port === "number" && Number.isInteger(port) && port > 0 ? port : DEFAULT_ADDRESS.port,
  };
}

export function serverUrl(address: ServerAddress, path = ""): string {
  return `http://${address.host}:${address.port}${path}`;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
