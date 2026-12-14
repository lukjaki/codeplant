import { describe, expect, it } from "vitest";
import { beltPath, easeInOutCubic, isoBox, isoToScreen, pointAlong, screenToIso, TILE_H, TILE_W } from "../src/floor/iso.ts";

describe("isometric projection", () => {
  it("is 2:1", () => {
    expect(TILE_W).toBe(2 * TILE_H);
  });
  it("maps unit axes to the classic diamond", () => {
    expect(isoToScreen(0, 0)).toEqual({ x: 0, y: 0 });
    expect(isoToScreen(1, 0)).toEqual({ x: TILE_W / 2, y: TILE_H / 2 });
    expect(isoToScreen(0, 1)).toEqual({ x: -TILE_W / 2, y: TILE_H / 2 });
    expect(isoToScreen(1, 1)).toEqual({ x: 0, y: TILE_H });
  });
  it("z lifts straight up", () => {
    expect(isoToScreen(2, 3, 1).y).toBe(isoToScreen(2, 3, 0).y - TILE_H);
    expect(isoToScreen(2, 3, 1).x).toBe(isoToScreen(2, 3, 0).x);
  });
  it("screenToIso inverts isoToScreen on the ground plane", () => {
    for (const [x, y] of [[0, 0], [3.5, -2], [-7, 11.25], [40, 6]] as const) {
      const s = isoToScreen(x, y);
      const g = screenToIso(s.x, s.y);
      expect(g.x).toBeCloseTo(x, 9);
      expect(g.y).toBeCloseTo(y, 9);
    }
  });
  it("box faces share edges", () => {
    const b = isoBox(1, 1, 2, 2, 1);
    expect(b.top[3]).toEqual(b.left[0]);
    expect(b.top[2]).toEqual(b.left[1]);
    expect(b.top[1]).toEqual(b.right[0]);
  });
});

describe("tween helpers", () => {
  it("easing is monotone and pinned at 0 and 1", () => {
    expect(easeInOutCubic(0)).toBe(0);
    expect(easeInOutCubic(1)).toBe(1);
    expect(easeInOutCubic(0.5)).toBeCloseTo(0.5);
    let last = -1;
    for (let t = 0; t <= 1; t += 0.05) {
      const v = easeInOutCubic(t);
      expect(v).toBeGreaterThanOrEqual(last);
      last = v;
    }
  });
  it("belt path hops onto the belt, runs along it, hops off", () => {
    expect(beltPath({ x: 10, y: 5 }, { x: 2, y: 0 })).toEqual([
      { x: 10, y: 5 },
      { x: 10, y: 0 },
      { x: 2, y: 0 },
    ]);
    expect(beltPath({ x: 2, y: 0 }, { x: 10, y: 0 })).toEqual([{ x: 2, y: 0 }, { x: 10, y: 0 }]);
  });
  it("pointAlong walks arc length", () => {
    const p = [{ x: 0, y: 0 }, { x: 0, y: 4 }, { x: 6, y: 4 }];
    expect(pointAlong(p, 0)).toEqual({ x: 0, y: 0 });
    expect(pointAlong(p, 0.2)).toEqual({ x: 0, y: 2 });
    expect(pointAlong(p, 0.7)).toEqual({ x: 3, y: 4 });
    expect(pointAlong(p, 1)).toEqual({ x: 6, y: 4 });
  });
});
