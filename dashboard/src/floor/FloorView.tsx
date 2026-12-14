import { useEffect, useRef } from "react";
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
}

export function FloorView({ floor, selectedJob, selectedStation, onStation, onJob, sourceKey }: Props) {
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

  return (
    <div className="floor">
      <div className="floor-canvas" ref={host} />
      <button className="fit" title="Reset view" onClick={() => renderer.current?.fit()}>
        Fit
      </button>
      <div className="legend">
        <span><i style={{ background: "#5b8def" }} /> feature</span>
        <span><i style={{ background: "#f0883e" }} /> bug</span>
        <span><i style={{ background: "#e5484d" }} /> escalated</span>
        <span className="hint">drag to pan · wheel to zoom · click a machine or crate</span>
      </div>
    </div>
  );
}
