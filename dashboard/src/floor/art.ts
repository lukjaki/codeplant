import type { Graphics } from "pixi.js";
import type { Pt } from "./iso.ts";
import { isoBox } from "./iso.ts";
import type { Station } from "../types.ts";

/** Flat palette; original art, drawn with Pixi Graphics only. */
export const COLORS = {
  background: 0x161a21,
  floor: 0x1f252e,
  floorEdge: 0x2a313c,
  grid: 0x262d38,
  belt: 0x3b4350,
  beltSide: 0x2b313b,
  beltStripe: 0x56606f,
  bay: 0x2a2620,
  bayEdge: 0xd9a441,
  escalated: 0xe5484d,
  waiting: 0xd9a441,
  working: 0x46c18b,
  text: 0xd8dee9,
  textDim: 0x8a94a6,
  feature: 0x5b8def,
  bug: 0xf0883e,
  unknown: 0x9aa4b2,
  selection: 0xffffff,
  badge: 0x0f1218,
};

export const STATION_COLORS: Record<Station, number> = {
  intake: 0x6c7a91,
  grill: 0xc8664a,
  reproduce: 0xb0568f,
  plan: 0x7a68c8,
  implement: 0x4f8fc9,
  verify: 0x3fa58c,
  review: 0x8fa846,
  ship: 0xc99a3f,
  merge_queue: 0x5f8f9f,
};

export const STATION_LABELS: Record<Station, string> = {
  intake: "Intake",
  grill: "Grill",
  reproduce: "Reproduce",
  plan: "Plan",
  implement: "Implement",
  verify: "Verify",
  review: "Review",
  ship: "Ship",
  merge_queue: "Merge queue",
};

export function shade(color: number, f: number): number {
  const r = Math.min(255, Math.max(0, Math.round(((color >> 16) & 0xff) * f)));
  const g = Math.min(255, Math.max(0, Math.round(((color >> 8) & 0xff) * f)));
  const b = Math.min(255, Math.max(0, Math.round((color & 0xff) * f)));
  return (r << 16) | (g << 8) | b;
}

const flat = (pts: Pt[]) => pts.flatMap((p) => [p.x, p.y]);

/** Draw a shaded iso box (three visible faces). */
export function drawBox(
  g: Graphics,
  x: number,
  y: number,
  w: number,
  d: number,
  h: number,
  color: number,
  outline?: { color: number; width: number; alpha?: number },
  z0 = 0,
): void {
  const b = isoBox(x, y, w, d, h, z0);
  g.poly(flat(b.left)).fill(shade(color, 0.72));
  g.poly(flat(b.right)).fill(shade(color, 0.55));
  g.poly(flat(b.top)).fill(color);
  if (outline) {
    const o = { width: outline.width, color: outline.color, alpha: outline.alpha ?? 1 };
    g.poly(flat(b.top)).stroke(o);
    g.poly(flat(b.left)).stroke(o);
    g.poly(flat(b.right)).stroke(o);
  }
}

/** A flat iso rectangle on the ground (z). */
export function drawTile(g: Graphics, x: number, y: number, w: number, d: number, z: number, color: number, alpha = 1): void {
  const b = isoBox(x, y, w, d, z);
  g.poly(flat(b.top)).fill({ color, alpha });
}

export function tileOutline(g: Graphics, x: number, y: number, w: number, d: number, z: number, color: number, width = 1.5, alpha = 1): void {
  const b = isoBox(x, y, w, d, z);
  g.poly(flat(b.top)).stroke({ color, width, alpha });
}

export function crateColor(workType: "feature" | "bug" | null): number {
  return workType === "feature" ? COLORS.feature : workType === "bug" ? COLORS.bug : COLORS.unknown;
}
