import { useEffect, useRef, type ReactNode } from "react";
import { FloorRenderer } from "./FloorRenderer.ts";
import type { FloorState } from "../reducer.ts";
import type { Station } from "../types.ts";

interface Props {
  floor: FloorState;
  selectedJob: string | null;
  selectedStation: Station | null;
  onStation(s: Station): void;
  onJob(id: string): void;
  /** Changes whenever the floor source switches (live ↔ replay) so crates are rebuilt. */
  sourceKey: string;
  /** HUD drawn over the canvas; gets a function that resets pan and zoom. */
  overlay?(fit: () => void): ReactNode;
  /** Job id → quiet or stalled crate tag; only while the server has `factory_activity` on. */
  badges?: ReadonlyMap<string, "quiet" | "stalled">;
}

const NO_BADGES: ReadonlyMap<string, "quiet" | "stalled"> = new Map();

export function FloorView({ floor, selectedJob, selectedStation, onStation, onJob, sourceKey, overlay, badges = NO_BADGES }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const renderer = useRef<FloorRenderer | null>(null);
  const cb = useRef({ onStation, onJob });
  cb.current = { onStation, onJob };

  useEffect(() => {
    const el = host.current;
    if (!el) return;
    const r = new FloorRenderer({ onStation: (s) => cb.current.onStation(s), onJob: (id) => cb.current.onJob(id) });
    renderer.current = r;
    if (import.meta.env.DEV) (window as unknown as { __floor?: FloorRenderer }).__floor = r;
    void r.init(el);
    return () => {
      r.destroy();
      renderer.current = null;
    };
  }, [sourceKey]);

  useEffect(() => {
    renderer.current?.update(floor);
  }, [floor, sourceKey]);

  useEffect(() => {
    renderer.current?.setSelection(selectedJob, selectedStation);
  }, [selectedJob, selectedStation, sourceKey]);

  useEffect(() => {
    renderer.current?.setBadges(badges);
  }, [badges, sourceKey]);

  return (
    <div className="floor">
      <div className="floor-canvas" ref={host} />
      {overlay?.(() => renderer.current?.fit())}
    </div>
  );
}
