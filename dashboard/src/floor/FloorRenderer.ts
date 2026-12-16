import { Application, Container, Graphics, Text, type FederatedPointerEvent } from "pixi.js";
import { STATIONS, type Station } from "../types.ts";
import { escalatedStations, stationCounts, visibleCrates, type Crate, type FloorState } from "../reducer.ts";
import { beltPath, depth, easeInOutCubic, isoToScreen, pointAlong, type Pt } from "./iso.ts";
import { BAY, BELT_END, BELT_START, EXIT_X, calloutText, crateTargets, machineOrigin, machineSlot, MACHINE_SIZE } from "./layout.ts";
import { COLORS, STATION_COLORS, STATION_LABELS, activityBadgeColor, crateColor, drawBox, drawTile, shade, tileOutline } from "./art.ts";

/**
 * Thin imperative renderer over the pure floor model. All placement decisions come from
 * reducer.ts / layout.ts; this file only draws and tweens.
 */

export interface FloorCallbacks {
  onStation(s: Station): void;
  onJob(id: string): void;
}

const TWEEN_MS = 600;
const FADE_MS = 600;
const FONT = "Space Grotesk, ui-sans-serif, system-ui, sans-serif";
const MONO = "Space Mono, ui-monospace, Menlo, monospace";

interface Tween {
  path: Pt[];
  start: number;
  dur: number;
}

interface CrateView {
  id: string;
  node: Container;
  body: Graphics;
  label: Text;
  /** The "QUIET" or "STALLED" tag above the label (flag `factory_activity`). */
  badge: Text;
  callout: Container;
  calloutText: Text;
  calloutBg: Graphics;
  pos: Pt;
  target: Pt;
  tween: Tween | null;
  moveSeq: number;
  /** When set, the crate fades out and is destroyed at the end. */
  fade: { start: number; afterTween: boolean } | null;
  drawKey: string;
}

interface MachineView {
  node: Container;
  pool: Graphics;
  body: Graphics;
  glow: Graphics;
  badge: Container;
  badgeBg: Graphics;
  badgeText: Text;
  drawKey: string;
}

export class FloorRenderer {
  private app = new Application();
  private world = new Container();
  private stripes = new Graphics();
  private callouts = new Container();
  private machines = new Map<Station, MachineView>();
  private crates = new Map<string, CrateView>();
  /** Crates that already left the floor (faded out); not recreated while they stay terminal. */
  private gone = new Set<string>();
  private baySlots = new Map<string, number>();
  private state: FloorState | null = null;
  private selectedJob: string | null = null;
  private selectedStation: Station | null = null;
  private badges: ReadonlyMap<string, "quiet" | "stalled"> = new Map();
  private beltOffset = 0;
  private clock = 0;
  private userMoved = false;
  private drag: { x: number; y: number; px: number; py: number; moved: boolean } | null = null;
  private suppressTap = false;
  private ready = false;
  private destroyed = false;
  private readonly reducedMotion: boolean;
  private resizeObserver: ResizeObserver | null = null;

  private readonly cb: FloorCallbacks;

  constructor(cb: FloorCallbacks) {
    this.cb = cb;
    this.reducedMotion = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
  }

  async init(host: HTMLElement): Promise<void> {
    // Pixi bakes text into textures: wait for the web fonts so labels don't render in the fallback face
    if (typeof document !== "undefined" && document.fonts) await Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 1500))]);
    if (this.destroyed) return;
    await this.app.init({
      resizeTo: host,
      background: COLORS.background,
      antialias: true,
      autoDensity: true,
      resolution: Math.min(2, window.devicePixelRatio || 1),
    });
    if (this.destroyed) {
      this.app.destroy(true, { children: true });
      return;
    }
    host.appendChild(this.app.canvas);
    this.app.canvas.setAttribute("aria-label", "Factory floor");
    this.world.sortableChildren = true;
    this.callouts.zIndex = 1e7;
    this.app.stage.addChild(this.world);
    this.buildStatic();
    this.world.addChild(this.callouts);
    this.setupPanZoom();
    this.fit();
    this.app.renderer.on("resize", () => {
      if (!this.userMoved) this.fit();
    });
    // resizeTo only follows window resizes; side panels change the host size too
    this.resizeObserver = new ResizeObserver(() => this.app.resize());
    this.resizeObserver.observe(host);
    this.app.ticker.add((t) => this.tick(t.deltaMS));
    this.ready = true;
    if (this.state) this.update(this.state);
  }

  destroy(): void {
    this.destroyed = true;
    this.resizeObserver?.disconnect();
    if (this.ready) this.app.destroy(true, { children: true });
  }

  update(state: FloorState): void {
    this.state = state;
    if (!this.ready) return;
    this.syncMachines(state);
    this.syncCrates(state);
  }

  setSelection(jobId: string | null, station: Station | null): void {
    this.selectedJob = jobId;
    this.selectedStation = station;
    if (this.state && this.ready) {
      for (const v of this.crates.values()) v.drawKey = "";
      for (const v of this.machines.values()) v.drawKey = "";
      this.update(this.state);
    }
  }

  /** Job id → quiet or stalled tag on its crate. Empty while the server has `factory_activity` off. */
  setBadges(badges: ReadonlyMap<string, "quiet" | "stalled">): void {
    this.badges = badges;
    if (this.state && this.ready) {
      for (const v of this.crates.values()) v.drawKey = "";
      this.update(this.state);
    }
  }

  /** Reset pan/zoom to fit the whole floor. */
  fit(): void {
    const corners = [
      isoToScreen(BELT_START - 1, -5),
      isoToScreen(EXIT_X + 1, -5),
      isoToScreen(BELT_START - 1, BAY.y + BAY.d + 1),
      isoToScreen(EXIT_X + 1, BAY.y + BAY.d + 1),
      isoToScreen(machineOrigin("intake").x, machineOrigin("intake").y, 3),
    ];
    const minX = Math.min(...corners.map((c) => c.x));
    const maxX = Math.max(...corners.map((c) => c.x));
    const minY = Math.min(...corners.map((c) => c.y)) - 40;
    const maxY = Math.max(...corners.map((c) => c.y));
    const { width, height } = this.app.screen;
    const k = Math.min(width / (maxX - minX), height / (maxY - minY)) * 0.95;
    this.world.scale.set(k);
    this.world.position.set(width / 2 - ((minX + maxX) / 2) * k, height / 2 - ((minY + maxY) / 2) * k);
    this.userMoved = false;
  }

  // ---------- static scenery ----------

  private buildStatic(): void {
    const ground = new Graphics();
    ground.zIndex = -1e6;
    // floor slab with a subtle grid
    drawTile(ground, BELT_START - 2, -6, EXIT_X - BELT_START + 4, BAY.y + BAY.d + 7.5, 0, COLORS.floor);
    for (let x = Math.ceil(BELT_START - 2); x <= EXIT_X + 2; x += 2) {
      const a = isoToScreen(x, -6);
      const b = isoToScreen(x, BAY.y + BAY.d + 1.5);
      ground.moveTo(a.x, a.y).lineTo(b.x, b.y).stroke({ color: COLORS.grid, width: 1 });
    }
    for (let y = -6; y <= BAY.y + BAY.d + 1.5; y += 2) {
      const a = isoToScreen(BELT_START - 2, y);
      const b = isoToScreen(EXIT_X + 2, y);
      ground.moveTo(a.x, a.y).lineTo(b.x, b.y).stroke({ color: COLORS.grid, width: 1 });
    }
    // holding bay
    drawTile(ground, BAY.x, BAY.y, BAY.w, BAY.d, 0.01, COLORS.bay);
    tileOutline(ground, BAY.x, BAY.y, BAY.w, BAY.d, 0.01, COLORS.bayEdge, 1.5, 0.45);
    // hazard ticks along the bay front edge
    for (let x = BAY.x + 0.5; x < BAY.x + BAY.w; x += 1) {
      drawTile(ground, x, BAY.y + BAY.d - 0.25, 0.5, 0.25, 0.02, COLORS.bayEdge, 0.35);
    }
    this.world.addChild(ground);
    const bayLabel = this.text("HOLDING BAY · WAITING ON YOU", 20, COLORS.bayEdge, true, MONO);
    const bl = isoToScreen(BAY.x + 0.3, BAY.y + BAY.d + 0.35);
    bayLabel.anchor.set(0, 0);
    bayLabel.position.set(bl.x, bl.y);
    bayLabel.skew.set(0, Math.atan2(1, 2));
    bayLabel.zIndex = -1e5;
    this.world.addChild(bayLabel);

    // conveyor belt
    const belt = new Graphics();
    belt.zIndex = -5e5;
    drawBox(belt, BELT_START, -0.5, BELT_END - BELT_START, 1, 0.15, COLORS.belt);
    // exit chute
    drawTile(belt, BELT_END, -0.6, EXIT_X - BELT_END + 1, 1.2, 0.02, shade(COLORS.belt, 0.8));
    this.world.addChild(belt);
    this.stripes.zIndex = -4e5;
    this.world.addChild(this.stripes);
    const exit = this.text("EXIT → MERGED", 16, COLORS.textDim, false, MONO);
    const ep = isoToScreen(EXIT_X + 0.5, 1.2);
    exit.position.set(ep.x, ep.y);
    exit.zIndex = -1e5;
    this.world.addChild(exit);

    for (const s of STATIONS) this.buildMachine(s);
  }

  private buildMachine(s: Station): void {
    const o = machineOrigin(s);
    const node = new Container();
    node.zIndex = depth(o.x + MACHINE_SIZE, o.y + MACHINE_SIZE) * 10;
    const glow = new Graphics();
    const body = new Graphics();
    const pool = new Graphics();
    pool.zIndex = -9e5;
    this.world.addChild(pool);
    node.addChild(glow, body);
    const label = this.text(STATION_LABELS[s], 22, COLORS.text, true);
    const lp = isoToScreen(o.x + MACHINE_SIZE / 2, o.y + MACHINE_SIZE / 2, 2.4);
    label.anchor.set(0.5, 1);
    label.position.set(lp.x, lp.y - 6);
    node.addChild(label);
    const badge = new Container();
    const badgeBg = new Graphics();
    const badgeText = this.text("0", 15, COLORS.text, true, MONO);
    badgeText.anchor.set(0.5);
    badge.addChild(badgeBg, badgeText);
    const bp = isoToScreen(o.x + MACHINE_SIZE, o.y, 1.9);
    badge.position.set(bp.x + 4, bp.y - 4);
    node.addChild(badge);
    node.eventMode = "static";
    node.cursor = "pointer";
    node.on("pointertap", () => {
      if (!this.suppressTap) this.cb.onStation(s);
    });
    this.world.addChild(node);
    this.machines.set(s, { node, pool, body, glow, badge, badgeBg, badgeText, drawKey: "" });
  }

  // ---------- machines ----------

  private syncMachines(state: FloorState): void {
    const counts = stationCounts(state);
    const red = escalatedStations(state);
    const busy = new Set<Station>();
    const waiting = new Set<Station>();
    for (const c of Object.values(state.crates)) {
      if (c.status === "working" && c.station) busy.add(c.station);
      if (c.status === "waiting" && c.station) waiting.add(c.station);
    }
    for (const s of STATIONS) {
      const v = this.machines.get(s)!;
      const key = `${counts[s]}|${red.has(s)}|${busy.has(s)}|${waiting.has(s)}|${this.selectedStation === s}`;
      if (key === v.drawKey) continue;
      v.drawKey = key;
      const o = machineOrigin(s);
      const color = STATION_COLORS[s];
      const g = v.body.clear();
      const outline = red.has(s)
        ? { color: COLORS.escalated, width: 2.5 }
        : this.selectedStation === s
          ? { color: COLORS.selection, width: 2 }
          : undefined;
      // plinth, body, hood and a chute that feeds the belt
      drawBox(g, o.x - 0.1, o.y - 0.1, MACHINE_SIZE + 0.2, MACHINE_SIZE + 0.2, 0.2, shade(color, 0.45));
      drawBox(g, o.x, o.y, MACHINE_SIZE, MACHINE_SIZE, 1.4, color, outline);
      drawBox(g, o.x + 0.4, o.y + 0.4, MACHINE_SIZE - 0.8, MACHINE_SIZE - 0.8, 1.9, shade(color, 1.18), undefined, 1.4);
      drawBox(g, o.x + 0.6, o.y + MACHINE_SIZE, 0.8, 0.6, 0.9, shade(color, 0.85));
      // status lamp
      const lamp = isoToScreen(o.x + MACHINE_SIZE, o.y + MACHINE_SIZE / 2, 1.2);
      const lampColor = red.has(s) ? COLORS.escalated : waiting.has(s) ? COLORS.waiting : busy.has(s) ? COLORS.working : shade(color, 0.6);
      if (red.has(s) || waiting.has(s) || busy.has(s)) g.circle(lamp.x + 6, lamp.y, 9).fill({ color: lampColor, alpha: 0.18 });
      g.circle(lamp.x + 6, lamp.y, 4).fill(lampColor);
      // red floor glow for escalations (pulsed in tick)
      v.glow.clear();
      // a warm sodium pool on the floor under a working machine (lighting, not a status colour)
      v.pool.clear();
      if (busy.has(s) && !red.has(s)) {
        for (let i = 0; i < 4; i++) {
          const e = 0.5 + i * 0.55;
          drawTile(v.pool, o.x - e, o.y - e, MACHINE_SIZE + 2 * e, MACHINE_SIZE + 2 * e + 1, 0.005, COLORS.pool, 0.035);
        }
      }
      if (red.has(s)) {
        drawTile(v.glow, o.x - 0.8, o.y - 0.8, MACHINE_SIZE + 1.6, MACHINE_SIZE + 1.6, 0, COLORS.escalated, 0.35);
        tileOutline(v.glow, o.x - 0.8, o.y - 0.8, MACHINE_SIZE + 1.6, MACHINE_SIZE + 1.6, 0, COLORS.escalated, 2, 0.9);
      }
      v.glow.visible = red.has(s);
      // queue badge
      v.badge.visible = counts[s] > 0;
      v.badgeText.text = String(counts[s]);
      const w = Math.max(26, v.badgeText.width + 14);
      v.badgeBg.clear().roundRect(-w / 2, -13, w, 26, 13).fill(COLORS.badge).stroke({ color: COLORS.badgeEdge, width: 1.5 });
    }
  }

  // ---------- crates ----------

  private syncCrates(state: FloorState): void {
    const now = this.clock;
    const visible = visibleCrates(state);
    const targets = crateTargets(visible.filter((c) => c.status !== "removed"), this.baySlots);
    const seen = new Set<string>();
    for (const c of visible) {
      seen.add(c.id);
      let v = this.crates.get(c.id);
      const leaving = c.status === "removed" || c.status === "exiting";
      if (!leaving) this.gone.delete(c.id);
      if (!v && leaving && (this.gone.has(c.id) || c.move === null)) continue; // already gone, or finished before we loaded
      if (c.status === "removed") {
        if (v && !v.fade) v.fade = { start: now, afterTween: false };
        continue;
      }
      const target = targets.get(c.id)!;
      if (!v) {
        const start = this.spawnPoint(c, target);
        v = this.makeCrate(c, start);
        this.crates.set(c.id, v);
      }
      const moved = c.move !== null && c.move.seq !== v.moveSeq;
      if (moved || v.target.x !== target.x || v.target.y !== target.y) {
        v.moveSeq = c.move?.seq ?? v.moveSeq;
        v.target = target;
        // real moves travel along the belt (backwards for repair loops); slot shuffles go straight
        this.startTween(v, target, now, moved);
      }
      if (c.status === "exiting" && !v.fade) v.fade = { start: now, afterTween: true };
      if (c.status !== "exiting" && v.fade) v.fade = null; // e.g. replay rewound
      this.drawCrate(v, c);
    }
    for (const [id, v] of this.crates) {
      if (!seen.has(id) && !v.fade) v.fade = { start: now, afterTween: false };
    }
  }

  private spawnPoint(c: Crate, target: Pt): Pt {
    if (c.move?.forkedFrom) {
      const parent = this.crates.get(c.move.forkedFrom);
      if (parent) return { ...parent.pos };
    }
    if (c.move && c.move.from === "intake") return machineSlot("intake", 0);
    return target;
  }

  private startTween(v: CrateView, target: Pt, now: number, alongBelt: boolean): void {
    if (this.reducedMotion) {
      v.pos = { ...target };
      v.tween = null;
      this.place(v);
      return;
    }
    const from = { ...v.pos };
    v.tween = { path: alongBelt ? beltPath(from, target) : [from, target], start: now, dur: TWEEN_MS };
  }

  private makeCrate(c: Crate, at: Pt): CrateView {
    const node = new Container();
    const body = new Graphics();
    const label = this.text(`#${c.job.ticket_number}`, 14, COLORS.text, true, MONO);
    label.anchor.set(0.5, 1);
    label.position.set(0, -24);
    const badge = this.text("", 11, COLORS.waiting, true, MONO);
    badge.anchor.set(0.5, 1);
    badge.position.set(0, -40);
    badge.visible = false;
    node.addChild(body, label, badge);
    node.eventMode = "static";
    node.cursor = "pointer";
    node.on("pointertap", () => {
      if (!this.suppressTap) this.cb.onJob(c.id);
    });
    this.world.addChild(node);
    const callout = new Container();
    const calloutBg = new Graphics();
    const calloutText = this.text("", 13, COLORS.text, false, MONO);
    calloutText.style.wordWrap = true;
    calloutText.style.wordWrapWidth = 170;
    calloutText.position.set(6, 4);
    callout.addChild(calloutBg, calloutText);
    callout.eventMode = "static";
    callout.cursor = "pointer";
    callout.on("pointertap", () => {
      if (!this.suppressTap) this.cb.onJob(c.id);
    });
    this.callouts.addChild(callout);
    const v: CrateView = {
      id: c.id,
      node,
      body,
      label,
      badge,
      callout,
      calloutText,
      calloutBg,
      pos: { ...at },
      target: { ...at },
      tween: null,
      moveSeq: -1,
      fade: null,
      drawKey: "",
    };
    this.place(v);
    return v;
  }

  private drawCrate(v: CrateView, c: Crate): void {
    const selected = this.selectedJob === c.id;
    const bay = c.inBay && (c.status === "waiting" || c.status === "escalated");
    const text = bay ? calloutText(c, 52) : "";
    const badge = this.badges.get(c.id) ?? null;
    const key = `${c.status}|${selected}|${text}|${c.job.ticket_number}|${badge ?? ""}`;
    if (key === v.drawKey) return;
    v.drawKey = key;
    const g = v.body.clear();
    const color = crateColor(c.status);
    const outline =
      c.status === "escalated"
        ? { color: COLORS.escalated, width: 2 }
        : selected
          ? { color: COLORS.selection, width: 2 }
          : { color: shade(color, 0.4), width: 1, alpha: 0.6 };
    g.ellipse(0, 2, 18, 8).fill({ color: 0x000000, alpha: 0.25 });
    drawBox(g, -0.32, -0.32, 0.64, 0.64, 0.6, color, outline);
    // tape across the lid
    drawTile(g, -0.32, -0.06, 0.64, 0.12, 0.605, shade(color, 1.35), 0.9);
    if (c.job.parent_job_id) g.circle(0, -12, 3).fill(COLORS.text); // split child marker
    v.label.text = `#${c.job.ticket_number}`;
    v.badge.visible = badge !== null;
    if (badge) {
      v.badge.text = badge.toUpperCase();
      v.badge.style.fill = activityBadgeColor(badge);
    }
    // callout
    v.callout.visible = bay;
    if (bay) {
      const accent = c.status === "escalated" ? COLORS.escalated : COLORS.waiting;
      v.calloutText.text = text;
      v.calloutText.style.fill = c.status === "escalated" ? 0xff8f92 : COLORS.waiting;
      const w = Math.min(184, v.calloutText.width + 12);
      const h = v.calloutText.height + 8;
      v.calloutBg.clear().roundRect(0, 0, w, h, 4).fill({ color: COLORS.badge, alpha: 0.92 }).stroke({ color: accent, width: 1.5 });
      v.calloutBg.moveTo(0, h / 2).lineTo(-8, h / 2 + 6).stroke({ color: accent, width: 1.5 });
    }
  }

  private place(v: CrateView): void {
    const s = isoToScreen(v.pos.x, v.pos.y, 0.15);
    v.node.position.set(s.x, s.y);
    v.node.zIndex = depth(v.pos.x, v.pos.y) * 10 + 5;
    v.callout.position.set(s.x + 16, s.y - 6);
  }

  // ---------- frame loop ----------

  private tick(dt: number): void {
    this.clock += dt;
    const now = this.clock;
    if (!this.reducedMotion) {
      this.beltOffset = (this.beltOffset + dt * 0.0012) % 1;
      // escalation glow pulses
      const pulse = 0.55 + 0.45 * Math.sin(now / 300);
      for (const m of this.machines.values()) if (m.glow.visible) m.glow.alpha = pulse;
    }
    this.drawStripes();
    for (const [id, v] of this.crates) {
      if (v.tween) {
        const t = Math.min(1, (now - v.tween.start) / v.tween.dur);
        v.pos = pointAlong(v.tween.path, easeInOutCubic(t));
        if (t >= 1) v.tween = null;
        this.place(v);
      }
      if (v.fade) {
        if (v.fade.afterTween && v.tween) continue;
        if (v.fade.afterTween) v.fade = { start: now, afterTween: false };
        const a = this.reducedMotion ? 0 : 1 - (now - v.fade.start) / FADE_MS;
        v.node.alpha = Math.max(0, a);
        v.callout.alpha = Math.max(0, a);
        if (a <= 0) {
          v.node.destroy({ children: true });
          v.callout.destroy({ children: true });
          this.crates.delete(id);
          this.gone.add(id);
        }
      } else if (v.node.alpha !== 1) {
        v.node.alpha = 1;
        v.callout.alpha = 1;
      }
    }
  }

  private drawStripes(): void {
    const g = this.stripes.clear();
    for (let x = BELT_START + this.beltOffset; x < BELT_END; x += 1) {
      const a = isoToScreen(x, -0.45, 0.15);
      const b = isoToScreen(x, 0.45, 0.15);
      g.moveTo(a.x, a.y).lineTo(b.x, b.y);
    }
    g.stroke({ color: COLORS.beltStripe, width: 2, alpha: 0.5 });
  }

  // ---------- pan & zoom ----------

  private setupPanZoom(): void {
    const stage = this.app.stage;
    stage.eventMode = "static";
    stage.hitArea = this.app.screen;
    stage.on("pointerdown", (e: FederatedPointerEvent) => {
      this.drag = { x: e.global.x, y: e.global.y, px: this.world.x, py: this.world.y, moved: false };
      this.suppressTap = false;
    });
    stage.on("globalpointermove", (e: FederatedPointerEvent) => {
      if (!this.drag) return;
      const dx = e.global.x - this.drag.x;
      const dy = e.global.y - this.drag.y;
      if (!this.drag.moved && Math.hypot(dx, dy) > 4) {
        this.drag.moved = true;
        this.suppressTap = true;
      }
      if (this.drag.moved) {
        this.world.position.set(this.drag.px + dx, this.drag.py + dy);
        this.userMoved = true;
      }
    });
    const end = () => {
      this.drag = null;
      // let the pointertap of this gesture see suppressTap, then clear it
      setTimeout(() => (this.suppressTap = false), 0);
    };
    stage.on("pointerup", end);
    stage.on("pointerupoutside", end);
    this.app.canvas.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        const rect = this.app.canvas.getBoundingClientRect();
        const px = e.clientX - rect.left;
        const py = e.clientY - rect.top;
        const old = this.world.scale.x;
        const k = Math.min(4, Math.max(0.2, old * Math.pow(1.0015, -e.deltaY)));
        const f = k / old;
        this.world.scale.set(k);
        this.world.position.set(px - (px - this.world.x) * f, py - (py - this.world.y) * f);
        this.userMoved = true;
      },
      { passive: false },
    );
  }

  private text(s: string, size: number, fill: number, bold: boolean, family = FONT): Text {
    return new Text({
      text: s,
      resolution: 2,
      style: { fontFamily: family, fontSize: size, fill, fontWeight: bold ? "600" : "400" },
    });
  }
}
