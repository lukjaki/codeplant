/** Isometric (2:1) projection: one grid unit is TILE_W wide and TILE_H tall on screen. */
export const TILE_W = 64;
export const TILE_H = TILE_W / 2;

export interface Pt {
  x: number;
  y: number;
}

/** World grid (x along the belt, y into depth, z up) to screen pixels. */
export function isoToScreen(x: number, y: number, z = 0): Pt {
  return { x: ((x - y) * TILE_W) / 2, y: ((x + y) * TILE_H) / 2 - z * TILE_H };
}

/** Screen pixels back to the ground plane (z = 0). Inverse of isoToScreen. */
export function screenToIso(sx: number, sy: number): Pt {
  const a = (2 * sx) / TILE_W; // x - y
  const b = (2 * sy) / TILE_H; // x + y
  return { x: (a + b) / 2, y: (b - a) / 2 };
}

/**
 * Screen-space corners of an iso box with footprint at (x, y), size (w, d), spanning z0..h
 * (grid units). `left` is the face towards +y, `right` the face towards +x.
 */
export function isoBox(x: number, y: number, w: number, d: number, h: number, z0 = 0) {
  const g = (dx: number, dy: number, z: number) => isoToScreen(x + dx, y + dy, z);
  return {
    top: [g(0, 0, h), g(w, 0, h), g(w, d, h), g(0, d, h)],
    left: [g(0, d, h), g(w, d, h), g(w, d, z0), g(0, d, z0)],
    right: [g(w, 0, h), g(w, d, h), g(w, d, z0), g(w, 0, z0)],
  };
}

/** Depth key for painter's ordering: larger is drawn later (closer to the viewer). */
export function depth(x: number, y: number): number {
  return x + y;
}

export const easeInOutCubic = (t: number): number => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

/** Polyline travel used for crate tweens: hop onto the belt (y = 0), run along it, hop off. */
export function beltPath(a: Pt, b: Pt): Pt[] {
  const pts: Pt[] = [a];
  if (Math.abs(a.y) > 1e-6) pts.push({ x: a.x, y: 0 });
  if (Math.abs(b.y) > 1e-6) pts.push({ x: b.x, y: 0 });
  pts.push(b);
  // drop zero-length segments
  return pts.filter((p, i) => i === 0 || Math.hypot(p.x - pts[i - 1]!.x, p.y - pts[i - 1]!.y) > 1e-6);
}

/** Point at fraction t (0..1) of a polyline's arc length. */
export function pointAlong(path: Pt[], t: number): Pt {
  if (path.length === 0) return { x: 0, y: 0 };
  if (path.length === 1 || t <= 0) return path[0]!;
  const segs: number[] = [];
  let total = 0;
  for (let i = 1; i < path.length; i++) {
    const l = Math.hypot(path[i]!.x - path[i - 1]!.x, path[i]!.y - path[i - 1]!.y);
    segs.push(l);
    total += l;
  }
  if (t >= 1 || total === 0) return path[path.length - 1]!;
  let d = t * total;
  for (let i = 0; i < segs.length; i++) {
    const l = segs[i]!;
    if (d <= l) {
      const a = path[i]!;
      const b = path[i + 1]!;
      const f = l === 0 ? 0 : d / l;
      return { x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f };
    }
    d -= l;
  }
  return path[path.length - 1]!;
}
