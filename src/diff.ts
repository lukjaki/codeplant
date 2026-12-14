import { isAbsolute, relative } from "node:path";

/** Added line numbers per file from `git diff -U0` output (new-file side). */
export function addedLines(unifiedDiff: string): Map<string, Set<number>> {
  const out = new Map<string, Set<number>>();
  let file: string | null = null;
  let line = 0;
  for (const raw of unifiedDiff.split("\n")) {
    if (raw.startsWith("+++ ")) {
      const p = raw.slice(4).trim();
      file = p === "/dev/null" ? null : p.replace(/^b\//, "");
      if (file && !out.has(file)) out.set(file, new Set());
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(raw);
    if (hunk) {
      line = Number(hunk[1]);
      continue;
    }
    if (!file) continue;
    if (raw.startsWith("+") && !raw.startsWith("+++")) {
      out.get(file)!.add(line);
      line++;
    } else if (raw.startsWith(" ")) {
      line++;
    }
  }
  return out;
}

/** Text of added and removed lines per file. */
export function diffLines(unifiedDiff: string): { file: string; added: string[]; removed: string[] }[] {
  const files: { file: string; added: string[]; removed: string[] }[] = [];
  let current: { file: string; added: string[]; removed: string[] } | null = null;
  let oldFile = "";
  for (const raw of unifiedDiff.split("\n")) {
    if (raw.startsWith("--- ")) {
      oldFile = raw.slice(4).trim().replace(/^a\//, "");
      continue;
    }
    if (raw.startsWith("+++ ")) {
      const p = raw.slice(4).trim();
      current = { file: p === "/dev/null" ? oldFile : p.replace(/^b\//, ""), added: [], removed: [] };
      files.push(current);
      continue;
    }
    if (!current || raw.startsWith("@@")) continue;
    if (raw.startsWith("+")) current.added.push(raw.slice(1));
    else if (raw.startsWith("-")) current.removed.push(raw.slice(1));
  }
  return files;
}

/** Line hit counts per file from an lcov report, keyed by repo-relative path. */
export function parseLcov(text: string, repoRoot: string): Map<string, Map<number, number>> {
  const out = new Map<string, Map<number, number>>();
  let current: Map<number, number> | null = null;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("SF:")) {
      const sf = line.slice(3);
      const rel = isAbsolute(sf) ? relative(repoRoot, sf) : sf.replace(/^\.\//, "");
      current = out.get(rel) ?? new Map();
      out.set(rel, current);
    } else if (line.startsWith("DA:") && current) {
      const [ln, hits] = line.slice(3).split(",");
      current.set(Number(ln), Math.max(current.get(Number(ln)) ?? 0, Number(hits)));
    } else if (line === "end_of_record") {
      current = null;
    }
  }
  return out;
}

export const TEST_FILE = /(^|\/)(__tests__|tests?|spec)\/|\.(test|spec)\.[^/]+$/;

/** Diff coverage over instrumentable added lines in non-test files. */
export function diffCoverage(
  added: Map<string, Set<number>>,
  lcov: Map<string, Map<number, number>>,
): { instrumentable: number; covered: number; uncovered: { file: string; line: number }[] } {
  let instrumentable = 0;
  let covered = 0;
  const uncovered: { file: string; line: number }[] = [];
  for (const [file, lines] of added) {
    if (TEST_FILE.test(file)) continue;
    const hits = lcov.get(file);
    if (!hits) continue;
    for (const l of lines) {
      if (!hits.has(l)) continue;
      instrumentable++;
      if ((hits.get(l) ?? 0) > 0) covered++;
      else uncovered.push({ file, line: l });
    }
  }
  return { instrumentable, covered, uncovered };
}

const SECRET_PATTERNS: [string, RegExp][] = [
  ["private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["AWS access key", /\bAKIA[0-9A-Z]{16}\b/],
  ["GitHub token", /\b(gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,})\b/],
  ["GitLab token", /\bglpat-[A-Za-z0-9_-]{20,}\b/],
  ["Slack token", /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/],
  ["Anthropic key", /\bsk-ant-[A-Za-z0-9_-]{20,}\b/],
  ["OpenAI key", /\bsk-(proj-)?[A-Za-z0-9]{32,}\b/],
  ["hard-coded credential", /\b(password|passwd|secret|api[_-]?key|token)\b\s*[:=]\s*["'][^"'\s]{12,}["']/i],
];

export function findSecrets(lines: { file: string; added: string[] }[]): string[] {
  const hits: string[] = [];
  for (const f of lines) {
    for (const l of f.added) {
      for (const [name, re] of SECRET_PATTERNS) if (re.test(l)) hits.push(`${name} in ${f.file}`);
    }
  }
  return [...new Set(hits)];
}

const SUSPICIOUS: [string, RegExp][] = [
  ["spawns processes", /\bchild_process\b|\bexecSync\(|\bspawn\(/],
  ["dynamic code evaluation", /\beval\(|new Function\(/],
  ["hard-coded remote URL", /https?:\/\/(?!localhost|127\.0\.0\.1|example\.(com|test|org))[a-z0-9.-]+\.[a-z]{2,}/i],
  ["long encoded blob", /[A-Za-z0-9+/=]{200,}/],
];

/** Changes that force human attention (flags, not failures). */
export function findSuspicious(lines: { file: string; added: string[] }[]): string[] {
  const hits: string[] = [];
  for (const f of lines) {
    if (TEST_FILE.test(f.file) || f.file.endsWith(".md") || f.file.endsWith(".lock") || f.file.endsWith("lock.yaml")) continue;
    for (const l of f.added) for (const [name, re] of SUSPICIOUS) if (re.test(l)) hits.push(`${name} in ${f.file}`);
  }
  return [...new Set(hits)];
}

/** Removed assertions in modified test files: a sign of weakened tests. */
export function weakenedTests(lines: { file: string; removed: string[] }[]): string[] {
  const out: string[] = [];
  for (const f of lines) {
    if (!TEST_FILE.test(f.file)) continue;
    const removedAsserts = f.removed.filter((l) => /\b(expect|assert|should)\b|\b(it|test)\(|\.toBe|\.toEqual|throw new Error/.test(l));
    if (removedAsserts.length) out.push(`${f.file}: ${removedAsserts.length} assertion line(s) removed`);
  }
  return out;
}

/** Dependency names added to package.json (dependencies + devDependencies). */
export function newDependencies(basePkg: string | null, headPkg: string | null): string[] {
  const names = (text: string | null) => {
    if (!text) return new Set<string>();
    try {
      const pkg = JSON.parse(text) as Record<string, Record<string, string> | undefined>;
      return new Set([...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.devDependencies ?? {})]);
    } catch {
      return new Set<string>();
    }
  };
  const before = names(basePkg);
  return [...names(headPkg)].filter((n) => !before.has(n));
}
