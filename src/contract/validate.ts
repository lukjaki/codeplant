import { existsSync, readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import type { z } from "zod";

export type Validated<T> = { ok: true; value: T; raw: string } | { ok: false; errors: string[] };

/** Split a markdown document into YAML frontmatter and body. */
export function parseFrontmatter(text: string): { data: unknown; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n([\s\S]*))?$/.exec(text);
  if (!m) throw new Error("missing YAML frontmatter: the file must start with a '---' block");
  return { data: parseYaml(m[1] ?? "") ?? {}, body: m[2] ?? "" };
}

export function formatIssues(error: z.ZodError): string[] {
  return error.issues.map((i) => `${i.path.length ? i.path.join(".") : "(root)"}: ${i.message}`);
}

/** Parse and validate an agent output file. Never throws for bad content. */
export function validateFile<S extends z.ZodTypeAny>(
  path: string,
  schema: S,
  kind: "markdown" | "json",
): Validated<z.infer<S>> {
  if (!existsSync(path)) return { ok: false, errors: [`missing output file ${path}`] };
  const raw = readFileSync(path, "utf8");
  let data: unknown;
  try {
    data = kind === "json" ? JSON.parse(raw) : parseFrontmatter(raw).data;
  } catch (e) {
    return { ok: false, errors: [`cannot parse ${kind}: ${(e as Error).message}`] };
  }
  const result = schema.safeParse(data);
  if (!result.success) return { ok: false, errors: formatIssues(result.error) };
  return { ok: true, value: result.data, raw };
}
