import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "..", "dashboard");
const css = readFileSync(join(root, "src", "styles.css"), "utf8");
const html = readFileSync(join(root, "index.html"), "utf8");

interface Rule {
  selector: string;
  decls: Record<string, string>;
  /** Enclosing at-rule, e.g. "@keyframes unack". */
  at: string | null;
}

/** A small CSS parser for this stylesheet: flat rules plus rules nested one level in at-rules. */
function parse(text: string, at: string | null = null): Rule[] {
  const src = text.replace(/\/\*[\s\S]*?\*\//g, "");
  const rules: Rule[] = [];
  let i = 0;
  while (i < src.length) {
    const open = src.indexOf("{", i);
    if (open < 0) break;
    const selector = src.slice(i, open).trim();
    let depth = 1;
    let j = open + 1;
    while (j < src.length && depth > 0) {
      if (src[j] === "{") depth++;
      else if (src[j] === "}") depth--;
      j++;
    }
    const body = src.slice(open + 1, j - 1);
    if (selector.startsWith("@")) rules.push(...parse(body, selector));
    else {
      const decls: Record<string, string> = {};
      for (const d of body.split(";")) {
        const c = d.indexOf(":");
        if (c > 0) decls[d.slice(0, c).trim()] = d.slice(c + 1).trim();
      }
      rules.push({ selector, decls, at });
    }
    i = j;
  }
  return rules;
}

const rules = parse(css);
const rootRule = rules.find((r) => r.selector === ":root")!;
const tokens: Record<string, string> = Object.fromEntries(Object.entries(rootRule.decls).filter(([k]) => k.startsWith("--")));

type RGB = [number, number, number];

/** Resolve a colour value (hex, rgb/rgba, or var(--token)) to RGB, or null when it is not a plain colour. */
function rgbOf(value: string): RGB | null {
  const v = value.trim();
  const m = /^var\((--[\w-]+)\)$/.exec(v);
  if (m) return tokens[m[1]!] ? rgbOf(tokens[m[1]!]!) : null;
  let h = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(v)?.[1];
  if (h) {
    if (h.length === 3) h = [...h].map((c) => c + c).join("");
    return [0, 2, 4].map((o) => parseInt(h!.slice(o, o + 2), 16)) as RGB;
  }
  const r = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/.exec(v);
  if (r) return [Number(r[1]), Number(r[2]), Number(r[3])];
  return null;
}

function luminance([r, g, b]: RGB): number {
  const lin = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function contrast(a: RGB, b: RGB): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

const bgOf = (r: Rule): string | undefined => r.decls["background"] ?? r.decls["background-color"];

/** Single selectors with their rule, so a selector list counts once for each selector. */
const bySelector = new Map<string, Rule[]>();
for (const r of rules) {
  if (r.at) continue;
  for (const s of r.selector.split(",").map((x) => x.trim())) bySelector.set(s, [...(bySelector.get(s) ?? []), r]);
}

/** The dark surfaces that text without its own background can sit on. */
const SURFACES = ["--steel-950", "--steel-900", "--steel-850", "--steel-800", "--floor-0"].map((t) => [t, rgbOf(tokens[t]!)!] as const);

/** Background of a selector: its own, else the nearest ancestor selector's, else null (a dark surface). */
function backgroundFor(selector: string, own: string | undefined): RGB | null {
  if (own) return rgbOf(own);
  const parts = selector.split(/\s+/);
  while (parts.length > 1) {
    parts.pop();
    const parent = (bySelector.get(parts.join(" ")) ?? []).map(bgOf).find((b) => b && rgbOf(b));
    if (parent) return rgbOf(parent);
  }
  return null;
}

interface Pair {
  where: string;
  text: string;
  fg: RGB;
  bg: RGB;
  bgName: string;
}

function textPairs(): Pair[] {
  const pairs: Pair[] = [];
  for (const r of rules) {
    const color = r.decls["color"];
    if (!color) continue;
    const fg = rgbOf(color);
    if (!fg) continue;
    const selectors = r.at ? [r.selector] : r.selector.split(",").map((x) => x.trim());
    for (const s of selectors) {
      const where = r.at ? `${r.at} ${s}` : s;
      const bg = backgroundFor(s, bgOf(r));
      if (bg) pairs.push({ where, text: color, fg, bg, bgName: bgOf(r) ?? "parent" });
      else for (const [name, surface] of SURFACES) pairs.push({ where, text: color, fg, bg: surface, bgName: name });
    }
  }
  return pairs;
}

describe("Night Shift tokens and fonts", () => {
  it("AC-1 styles.css defines the steel, bone, sodium and alarm tokens, including --alarm-600: #c93a40", () => {
    for (const family of ["steel", "bone", "sodium", "alarm"]) {
      const defined = Object.keys(tokens).filter((t) => t.startsWith(`--${family}-`));
      expect(defined.length, `--${family}-* tokens`).toBeGreaterThan(0);
      for (const t of defined) expect(rgbOf(tokens[t]!), t).not.toBeNull();
    }
    expect(tokens["--alarm-600"]?.toLowerCase()).toBe("#c93a40");
    expect(tokens["--alarm-500"]?.toLowerCase()).toBe("#e5484d");
    expect(tokens["--sodium-500"]?.toLowerCase()).toBe("#f2c14e");
    expect(tokens["--steel-900"]?.toLowerCase()).toBe("#0e0e0c");
    expect(tokens["--bone-100"]?.toLowerCase()).toBe("#e8e3d6");
  });

  it("AC-1 index.html loads Space Grotesk, Space Mono and Saira Stencil One and styles.css uses them", () => {
    const link = /<link[^>]+href="(https:\/\/fonts\.googleapis\.com\/css2\?[^"]+)"/.exec(html)?.[1] ?? "";
    for (const f of ["Space+Grotesk", "Space+Mono", "Saira+Stencil+One"]) expect(link).toContain(`family=${f}`);
    const fonts: Record<string, string> = { "--font-display": "Saira Stencil One", "--font-sans": "Space Grotesk", "--font-mono": "Space Mono" };
    const families = rules.flatMap((r) => [r.decls["font-family"] ?? ""]);
    for (const [token, name] of Object.entries(fonts)) {
      expect(tokens[token]?.startsWith(`"${name}"`), `${token} starts with ${name}`).toBe(true);
      expect(families.some((f) => f.includes(`var(${token})`)), `${token} is used`).toBe(true);
    }
  });
});

describe("P1 alarm flash", () => {
  it("AC-7 the unacknowledged P1 tile animation has a 1s period and its on frame uses --alarm-600 with white text", () => {
    const rule = rules.find((r) => !r.at && r.selector === ".alarm.p1.unacked");
    expect(rule).toBeDefined();
    const anim = /^([\w-]+)\s+1s\b.*\binfinite\b/.exec(rule!.decls["animation"] ?? "");
    expect(anim, rule!.decls["animation"]).not.toBeNull();
    const frames = rules.filter((r) => r.at === `@keyframes ${anim![1]}`);
    const on = frames.find((f) => f.selector.split(",").map((s) => s.trim()).includes("0%"));
    expect(on).toBeDefined();
    expect(bgOf(on!)).toBe("var(--alarm-600)");
    expect(rgbOf(on!.decls["color"]!)).toEqual([255, 255, 255]);
  });
});

describe("text contrast", () => {
  it("AC-8 every text and background pair in styles.css has a contrast ratio of 4.5:1 or more", () => {
    const pairs = textPairs();
    expect(pairs.length).toBeGreaterThan(50);
    const low = pairs
      .map((p) => ({ ...p, ratio: contrast(p.fg, p.bg) }))
      .filter((p) => p.ratio < 4.5)
      .map((p) => `${p.where}: ${p.text} on ${p.bgName} = ${p.ratio.toFixed(2)}`);
    expect(low).toEqual([]);
  });

  it("AC-8 no rule uses --bone-600 as a text colour", () => {
    const uses = rules.filter((r) => r.decls["color"]?.includes("--bone-600")).map((r) => r.selector);
    expect(uses).toEqual([]);
    // the token stays for non-text marks such as the status dot
    expect(tokens["--bone-600"]).toBeDefined();
  });

  it("AC-8 every rule with white text on a red background uses --alarm-600", () => {
    const red = new Set(Object.keys(tokens).filter((t) => t.startsWith("--alarm-")).map((t) => `var(${t})`));
    const whiteOnRed = rules.filter((r) => {
      const fg = r.decls["color"] ? rgbOf(r.decls["color"]) : null;
      const bg = bgOf(r);
      return fg?.join() === "255,255,255" && bg !== undefined && (red.has(bg) || /^#(e5484d|c93a40)$/i.test(bg));
    });
    expect(whiteOnRed.length).toBeGreaterThan(0);
    for (const r of whiteOnRed) expect(bgOf(r), r.selector).toBe("var(--alarm-600)");
  });
});
