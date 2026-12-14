import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Per-project secrets behind a pluggable provider (ADR-0012). Secrets are scoped by project
 * and handed only to the code that needs them: the forge token to codeplant's own forge
 * adapter, agent keys to agent runs. Agents never receive forge credentials.
 */
export interface SecretProvider {
  get(projectId: string | null, name: string): Promise<string | undefined>;
  set?(projectId: string | null, name: string, value: string): Promise<void>;
  list?(projectId: string | null): Promise<string[]>;
}

/** `CODEPLANT_<PROJECT>_<NAME>` (project-scoped) or `CODEPLANT_<NAME>` (server-wide). */
export class EnvSecretProvider implements SecretProvider {
  constructor(private readonly env: NodeJS.ProcessEnv = process.env) {}

  static key(projectId: string | null, name: string): string {
    const norm = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, "_");
    return projectId ? `CODEPLANT_${norm(projectId)}_${norm(name)}` : `CODEPLANT_${norm(name)}`;
  }

  async get(projectId: string | null, name: string): Promise<string | undefined> {
    return this.env[EnvSecretProvider.key(projectId, name)];
  }
}

interface EncryptedFile {
  version: 1;
  iv: string;
  tag: string;
  data: string;
}

/**
 * Built-in encrypted store: one AES-256-GCM file, key derived from CODEPLANT_MASTER_KEY.
 * Falls back to environment variables for anything not stored.
 */
export class EncryptedFileSecretProvider implements SecretProvider {
  private readonly key: Buffer;
  private readonly fallback = new EnvSecretProvider();

  constructor(
    private readonly path: string,
    masterKey: string | undefined = process.env.CODEPLANT_MASTER_KEY,
  ) {
    if (!masterKey) throw new Error("CODEPLANT_MASTER_KEY is not set; it encrypts the secrets file");
    this.key = createHash("sha256").update(masterKey).digest();
  }

  private read(): Record<string, string> {
    if (!existsSync(this.path)) return {};
    const file = JSON.parse(readFileSync(this.path, "utf8")) as EncryptedFile;
    const decipher = createDecipheriv("aes-256-gcm", this.key, Buffer.from(file.iv, "base64"));
    decipher.setAuthTag(Buffer.from(file.tag, "base64"));
    const plain = Buffer.concat([decipher.update(Buffer.from(file.data, "base64")), decipher.final()]);
    return JSON.parse(plain.toString("utf8")) as Record<string, string>;
  }

  private write(values: Record<string, string>): void {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    const data = Buffer.concat([cipher.update(JSON.stringify(values), "utf8"), cipher.final()]);
    const file: EncryptedFile = { version: 1, iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: data.toString("base64") };
    mkdirSync(dirname(this.path), { recursive: true });
    writeFileSync(this.path, JSON.stringify(file), { mode: 0o600 });
  }

  private static slot(projectId: string | null, name: string): string {
    return `${projectId ?? "*"}/${name}`;
  }

  async get(projectId: string | null, name: string): Promise<string | undefined> {
    return this.read()[EncryptedFileSecretProvider.slot(projectId, name)] ?? (await this.fallback.get(projectId, name));
  }

  async set(projectId: string | null, name: string, value: string): Promise<void> {
    const values = this.read();
    values[EncryptedFileSecretProvider.slot(projectId, name)] = value;
    this.write(values);
  }

  async list(projectId: string | null): Promise<string[]> {
    const prefix = `${projectId ?? "*"}/`;
    return Object.keys(this.read())
      .filter((k) => k.startsWith(prefix))
      .map((k) => k.slice(prefix.length));
  }
}
