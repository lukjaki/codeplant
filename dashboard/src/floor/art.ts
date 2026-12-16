import type { Graphics } from "pixi.js";
import type { Pt } from "./iso.ts";
import { isoBox } from "./iso.ts";
import type { Station } from "../types.ts";

/**
 * Night Shift palette (see styles.css tokens). Grey is normal; colour only for abnormal states:
 * sodium = waiting on a human (P2), alarm = tripped (P1). Working machines glow with a warm lamp, never green.
 */
export const COLORS = {
  background: 0x0a0a09, // floor-0
  floor: 0x121210,
  floorEdge: 0x24231f,
  grid: 0x1c1b18,
  belt: 0x2b2a25,
  beltSide: 0x1c1b18,
  beltStripe: 0x4a4842,
  bay: 0x14120c,
  bayEdge: 0xf2c14e, // sodium-500
  escalated: 0xe5484d, // alarm-500
  waiting: 0xf2c14e, // sodium-500
  working: 0xf4efe2, // lamp
  pool: 0xf2c14e,
  text: 0xe8e3d6, // bone-100
  textDim: 0x9a968c, // bone-400
  crate: 0xd9d4c7,
  selection: 0xffffff,
  badge: 0x0e0e0c, // steel-900
  badgeEdge: 0x3a3933, // steel-500
  steel: 0x4a4842,
};

/** Colour of the quiet or stalled tag on a crate (flag `factory_activity`): sodium for quiet, alarm for stalled. */
export function activityBadgeColor(badge: "quiet" | "stalled"): number {
  return badge === "stalled" ? COLORS.escalated : COLORS.waiting;
}

/** Machines are one steel; the line reads by shape and label, not by a rainbow. */
export const STATION_COLORS: Record<Station, number> = {
  intake: 0x4a4842,
  grill: 0x4d4a43,
  reproduce: 0x48463f,
  plan: 0x4b4943,
  implement: 0x4f4c45,
  verify: 0x4a4842,
  review: 0x4c4a44,
  ship: 0x48463f,
  merge_queue: 0x46443e,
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

/** Crate colour by what it needs: red if tripped, sodium if waiting on a human, bone otherwise. */
export function crateColor(status: string): number {
  return status === "escalated" ? COLORS.escalated : status === "waiting" ? COLORS.waiting : COLORS.crate;
}
