import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { ArrowRight, FileSearch, FolderKanban, Maximize2, Minimize2, Minus, Plus, RotateCcw, RotateCw, Scan, X } from 'lucide-react';
import type { BankScope, RiskHotspotRecord, RiskSignalArc, WorkspaceSnapshot } from '../domain/types';

/**
 * Command Center map: the approved relief image of India as a flat, zoomable, pannable and
 * rotatable stage, with risk hotspots and bank hubs plotted from the snapshot.
 *
 * Geographic placement: the image is an oblique render, so lat/lng is mapped to image pixels with
 * an affine fit to six visible city clusters (least squares). Placement is approximate and the
 * locations themselves are synthetic demo data.
 */

const IMG_W = 2000;
const IMG_H = 1116;
const SEA = '#2b3442';

// [lng, lat] -> [x, y] calibration landmarks read off the image.
const LANDMARKS: Array<[number, number, number, number]> = [
  [77.21, 28.61, 745, 320], // Delhi
  [72.88, 19.08, 810, 700], // Mumbai
  [88.36, 22.57, 1410, 370], // Kolkata
  [80.27, 13.08, 1415, 765], // Chennai
  [77.59, 12.97, 1240, 820], // Bengaluru
  [78.49, 17.39, 1160, 650], // Hyderabad
];

/** Least-squares affine fit: x = a·lng + b·lat + c, y = d·lng + e·lat + f. */
function fitAffine() {
  const solve3 = (m: number[][], v: number[]) => {
    const A = m.map((r, i) => [...r, v[i]]);
    for (let i = 0; i < 3; i++) {
      let p = i;
      for (let r = i + 1; r < 3; r++) if (Math.abs(A[r][i]) > Math.abs(A[p][i])) p = r;
      [A[i], A[p]] = [A[p], A[i]];
      for (let r = 0; r < 3; r++) {
        if (r === i) continue;
        const f = A[r][i] / A[i][i];
        for (let c = i; c < 4; c++) A[r][c] -= f * A[i][c];
      }
    }
    return [A[0][3] / A[0][0], A[1][3] / A[1][1], A[2][3] / A[2][2]];
  };
  const M = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];
  const vx = [0, 0, 0];
  const vy = [0, 0, 0];
  for (const [lng, lat, x, y] of LANDMARKS) {
    const row = [lng, lat, 1];
    for (let i = 0; i < 3; i++) {
      for (let j = 0; j < 3; j++) M[i][j] += row[i] * row[j];
      vx[i] += row[i] * x;
      vy[i] += row[i] * y;
    }
  }
  const [a, b, c] = solve3(M, vx);
  const [d, e, f] = solve3(M, vy);
  return (lat: number, lng: number): [number, number] => [a * lng + b * lat + c, d * lng + e * lat + f];
}
const project = fitAffine();

const CITIES: Array<[string, number, number]> = [
  ['New Delhi', 28.61, 77.21], ['Mumbai', 19.08, 72.88], ['Kolkata', 22.57, 88.36], ['Chennai', 13.08, 80.27],
  ['Bengaluru', 12.97, 77.59], ['Hyderabad', 17.39, 78.49], ['Ahmedabad', 23.02, 72.57], ['Pune', 18.52, 73.86],
  ['Jaipur', 26.91, 75.79], ['Lucknow', 26.85, 80.95], ['Bhopal', 23.26, 77.41], ['Patna', 25.59, 85.14],
  ['Guwahati', 26.14, 91.74], ['Bhubaneswar', 20.3, 85.82], ['Kochi', 9.93, 76.27], ['Madurai', 9.93, 78.12],
  ['Nagpur', 21.15, 79.09], ['Chandigarh', 30.73, 76.78], ['Srinagar', 34.08, 74.8], ['Visakhapatnam', 17.69, 83.22],
];

const SEV_COLOR: Record<string, string> = {
  CRITICAL: '#E53945',
  HIGH: '#F97316',
  MEDIUM: '#E5A12B',
  LOW: '#38BDF8',
  NORMAL: '#10A66A',
};
const ARC_STYLE: Record<RiskSignalArc['severity'], { color: string; dash?: string; label: string }> = {
  HIGH_RISK: { color: '#E53945', label: 'High-risk signal' },
  REVIEW: { color: '#E5A12B', label: 'Review signal' },
  VERIFIED_REL: { color: '#22D3EE', label: 'Verified link' },
  INFERRED: { color: '#C4B5FD', dash: '10 8', label: 'Inferred (not confirmed)' },
  BOUNDARY: { color: '#CBD5E1', dash: '4 8', label: 'Unknown boundary' },
};

interface Props {
  snapshot: WorkspaceSnapshot;
  selectedHotspotId: string | null;
  bankScope: BankScope;
  onSelectBankScope: (scope: BankScope) => void;
  onSelectHotspot: (hotspot: RiskHotspotRecord) => void;
  onOpenCase?: (caseId: string, section?: string) => void;
}

export function IndiaImageMap({ snapshot, selectedHotspotId, bankScope, onSelectBankScope, onSelectHotspot, onOpenCase }: Props) {
  const frameRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 800, h: 450 });
  const [zoom, setZoom] = useState(1);
  const zoomRef = useRef(1);
  const [rot, setRot] = useState(0);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [mode, setMode] = useState<'india' | 'banks'>('india');
  const [openId, setOpenId] = useState<string | null>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const drag = useRef<{ x: number; y: number; px: number; py: number } | null>(null);

  useEffect(() => {
    const el = frameRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    setSize({ w: el.clientWidth, h: el.clientHeight });
    const onFs = () => setFullscreen(document.fullscreenElement === el);
    document.addEventListener('fullscreenchange', onFs);
    return () => {
      ro.disconnect();
      document.removeEventListener('fullscreenchange', onFs);
    };
  }, []);

  // Base scale: the image always covers the whole frame (no empty side bands).
  const base = Math.max(size.w / IMG_W, size.h / IMG_H);
  const scale = base * zoom;

  const clampPan = useCallback(
    (p: { x: number; y: number }, z = zoom) => {
      const s = base * z;
      const mx = Math.max(0, (IMG_W * s - size.w) / 2 + (z > 1 ? size.w * 0.15 : 0));
      const my = Math.max(0, (IMG_H * s - size.h) / 2 + (z > 1 ? size.h * 0.15 : 0));
      return { x: Math.max(-mx, Math.min(mx, p.x)), y: Math.max(-my, Math.min(my, p.y)) };
    },
    [base, size.w, size.h, zoom]
  );

  const zoomBy = (factor: number) => {
    const nz = Math.max(1, Math.min(5, zoomRef.current * factor));
    zoomRef.current = nz;
    setZoom(nz);
    setPan((p) => clampPan(p, nz));
  };

  const zoomFn = useRef(zoomBy);
  zoomFn.current = zoomBy;
  useEffect(() => {
    const el = frameRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      zoomFn.current(e.deltaY < 0 ? 1.15 : 1 / 1.15);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);
  const onPointerDown = (e: ReactPointerEvent) => {
    if ((e.target as HTMLElement).closest('[data-map-ui]')) return;
    drag.current = { x: e.clientX, y: e.clientY, px: pan.x, py: pan.y };
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  };
  const onPointerMove = (e: ReactPointerEvent) => {
    if (!drag.current) return;
    if (e.shiftKey) {
      setRot((r) => r + (e.movementX || 0) * 0.3);
      return;
    }
    setPan(clampPan({ x: drag.current.px + (e.clientX - drag.current.x), y: drag.current.py + (e.clientY - drag.current.y) }));
  };
  const onPointerUp = () => {
    drag.current = null;
  };

  const hotspots = snapshot.riskHotspots;
  const arcs = snapshot.riskSignalArcs;
  const hubs = useMemo(() => hotspots.filter((h) => h.isInstitutionHub), [hotspots]);
  const shown = mode === 'banks' ? hubs : hotspots;
  const open = hotspots.find((h) => h.id === openId) ?? null;

  const stageStyle = {
    width: IMG_W,
    height: IMG_H,
    left: '50%',
    top: '50%',
    transform: `translate(calc(-50% + ${pan.x}px), calc(-50% + ${pan.y}px)) scale(${scale}) rotate(${rot}deg)`,
    transformOrigin: 'center center',
    transition: drag.current ? 'none' : 'transform 220ms ease-out',
  } as const;
  const counter = `translate(-50%, -50%) rotate(${-rot}deg) scale(${1 / scale})`;

  const toggleFullscreen = () => {
    const el = frameRef.current;
    if (!el) return;
    if (document.fullscreenElement) void document.exitFullscreen();
    else void el.requestFullscreen?.();
  };

  const reset = () => {
    zoomRef.current = 1;
    setZoom(1);
    setRot(0);
    setPan({ x: 0, y: 0 });
  };

  return (
    <section
      aria-label="India risk map"
      data-testid="india-image-map"
      className="relative h-full min-h-[320px] rounded-2xl overflow-hidden border border-[#1f2a38] shadow-sm"
      style={{ background: SEA }}
    >
      <div
        ref={frameRef}
        className="absolute inset-0 cursor-grab active:cursor-grabbing touch-none select-none"
        style={{ background: SEA }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
      >
        <div className="absolute" style={stageStyle}>
          <img src="/maps/india-relief.webp" alt="Relief map of India" draggable={false} className="absolute inset-0 w-full h-full pointer-events-none" />

          {/* Signal arcs (Banks mode shows all; India mode shows high-risk only). */}
          <svg className="absolute inset-0 pointer-events-none" width={IMG_W} height={IMG_H} viewBox={`0 0 ${IMG_W} ${IMG_H}`}>
            {arcs
              .filter((a) => mode === 'banks' || a.severity === 'HIGH_RISK' || a.severity === 'BOUNDARY')
              .map((a) => {
                const [x1, y1] = project(a.fromCoords.lat, a.fromCoords.lng);
                const [x2, y2] = project(a.toCoords.lat, a.toCoords.lng);
                const mx = (x1 + x2) / 2;
                const my = (y1 + y2) / 2 - Math.hypot(x2 - x1, y2 - y1) * 0.22;
                const st = ARC_STYLE[a.severity];
                return (
                  <g key={a.id}>
                    <path d={`M${x1},${y1} Q${mx},${my} ${x2},${y2}`} fill="none" stroke={st.color} strokeOpacity="0.35" strokeWidth={10 / scale} />
                    <path d={`M${x1},${y1} Q${mx},${my} ${x2},${y2}`} fill="none" stroke={st.color} strokeWidth={3 / scale} strokeDasharray={st.dash} strokeLinecap="round">
                      <title>{`${a.label} · ${a.fromLabel} → ${a.toLabel} (${a.provenance})`}</title>
                    </path>
                  </g>
                );
              })}
          </svg>

          {zoom >= 1.5 &&
            CITIES.map(([name, lat, lng]) => {
              const [x, y] = project(lat, lng);
              return (
                <span key={name} className="absolute pointer-events-none flex items-center gap-1" style={{ left: x, top: y, transform: counter }}>
                  <span className="w-1.5 h-1.5 rounded-full bg-white/90 shadow" />
                  <span className="text-[10.5px] font-semibold text-white [text-shadow:0_1px_3px_rgba(0,0,0,0.9)] whitespace-nowrap">{name}</span>
                </span>
              );
            })}

          {shown.map((h) => {
            const [x, y] = project(h.coords.lat, h.coords.lng);
            const color = SEV_COLOR[h.severity] ?? '#38BDF8';
            const active = selectedHotspotId === h.id || openId === h.id;
            return (
              <button
                key={h.id}
                type="button"
                data-map-ui
                aria-label={`${h.locationLabel}, ${h.bankName}, ${h.activeAlertCount} alerts`}
                onClick={() => {
                  setOpenId(h.id);
                  onSelectHotspot(h);
                  if (mode === 'banks' && h.isInstitutionHub) onSelectBankScope(h.bankId);
                }}
                onMouseEnter={() => setOpenId(h.id)}
                className="absolute group"
                style={{ left: x, top: y, transform: counter }}
              >
                <span className="relative flex items-center justify-center">
                  {h.severity !== 'NORMAL' && <span className="absolute w-9 h-9 rounded-full animate-ping opacity-40" style={{ background: color }} />}
                  <span
                    className={`relative w-4 h-4 rounded-full border-2 border-white shadow-[0_0_12px_rgba(0,0,0,0.5)] ${active ? 'scale-125' : ''}`}
                    style={{ background: color }}
                  />
                </span>
                <span className="absolute left-1/2 -translate-x-1/2 -top-8 whitespace-nowrap rounded-md bg-[#0f172a]/85 px-2 py-0.5 text-[11px] font-semibold text-white shadow">
                  {h.isInstitutionHub ? h.bankShortName : h.locationLabel}
                  {h.activeAlertCount > 0 && <span className="ml-1.5 font-mono text-[#FCA5A5]">{h.activeAlertCount}</span>}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Header + controls */}
      <div data-map-ui className="absolute top-3 left-3 right-3 flex items-start justify-between gap-2 pointer-events-none">
        <div className="pointer-events-auto rounded-xl bg-[#0f172a]/75 backdrop-blur px-3 py-2 text-white">
          <h2 className="text-[13px] font-semibold">India Risk Map</h2>
          {mode === 'banks' && (
            <div className="mt-1.5 flex flex-wrap gap-1">
              {[{ id: 'ALL_AUTHORIZED' as BankScope, label: 'All banks' }, ...hubs.map((h) => ({ id: h.bankId as BankScope, label: h.bankShortName }))]
                .filter((b, i, arr) => arr.findIndex((x) => x.id === b.id) === i)
                .map((b) => (
                  <button
                    key={b.id}
                    type="button"
                    aria-pressed={bankScope === b.id}
                    onClick={() => onSelectBankScope(b.id)}
                    className={`rounded-md px-2 py-0.5 text-[10.5px] font-semibold ${bankScope === b.id ? 'bg-[#1769E0] text-white' : 'bg-white/10 text-[#E2E8F0] hover:bg-white/20'}`}
                  >
                    {b.label}
                  </button>
                ))}
            </div>
          )}
          <p className="text-[10.5px] text-[#CBD5E1]">Synthetic locations · {hotspots.reduce((s, h) => s + h.activeAlertCount, 0)} alerts · {hubs.length} bank hubs</p>
        </div>
        <div className="pointer-events-auto flex items-center gap-1.5">
          <div className="flex rounded-lg bg-[#0f172a]/75 backdrop-blur p-0.5" role="group" aria-label="Map mode">
            {(
              [
                ['india', 'Hotspots'],
                ['banks', 'Banks'],
              ] as const
            ).map(([m, l]) => (
              <button
                key={m}
                type="button"
                aria-pressed={mode === m}
                onClick={() => setMode(m)}
                className={`px-2.5 py-1 rounded-md text-[11px] font-semibold ${mode === m ? 'bg-white text-[#102B50]' : 'text-[#E2E8F0] hover:text-white'}`}
              >
                {l}
              </button>
            ))}
          </div>
          <div className="flex rounded-lg bg-[#0f172a]/75 backdrop-blur p-0.5">
            {[
              { l: 'Zoom in', i: <Plus className="w-3.5 h-3.5" />, f: () => zoomBy(1.3) },
              { l: 'Zoom out', i: <Minus className="w-3.5 h-3.5" />, f: () => zoomBy(1 / 1.3) },
              { l: 'Rotate left', i: <RotateCcw className="w-3.5 h-3.5" />, f: () => setRot((r) => r - 15) },
              { l: 'Rotate right', i: <RotateCw className="w-3.5 h-3.5" />, f: () => setRot((r) => r + 15) },
              { l: 'Reset view', i: <Scan className="w-3.5 h-3.5" />, f: reset },
              { l: fullscreen ? 'Exit full screen' : 'Full screen', i: fullscreen ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />, f: toggleFullscreen },
            ].map((b) => (
              <button key={b.l} type="button" aria-label={b.l} title={b.l} onClick={b.f} className="p-1.5 rounded-md text-[#E2E8F0] hover:bg-white/15 hover:text-white">
                {b.i}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Legend */}
      <div className="absolute bottom-3 left-3 flex flex-wrap gap-x-3 gap-y-1 rounded-xl bg-[#0f172a]/75 backdrop-blur px-3 py-1.5 text-[10.5px] text-[#E2E8F0] pointer-events-none">
        {(['CRITICAL', 'HIGH', 'MEDIUM', 'NORMAL'] as const).map((s) => (
          <span key={s} className="inline-flex items-center gap-1">
            <span className="w-2 h-2 rounded-full" style={{ background: SEV_COLOR[s] }} />
            {s === 'NORMAL' ? 'Healthy' : s[0] + s.slice(1).toLowerCase()}
          </span>
        ))}
        {mode === 'banks' && (
          <span className="inline-flex items-center gap-1">
            <span className="w-4 border-t-2 border-dashed border-[#C4B5FD]" /> inferred / unknown
          </span>
        )}
        <span className="text-[#94A3B8]">Drag to pan · scroll to zoom · Shift+drag to rotate</span>
      </div>

      {/* Hotspot detail card */}
      {open && (
        <div data-map-ui className="absolute right-3 bottom-3 w-[290px] rounded-xl bg-white/97 shadow-lg border border-[#E2EAF4] p-3 text-xs" role="dialog" aria-label={`${open.locationLabel} details`}>
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="font-semibold text-[13px] text-[#102B50] truncate">{open.locationLabel}</div>
              <div className="text-[11px] text-[#64748B] truncate">{open.bankName}</div>
            </div>
            <button type="button" aria-label="Close" onClick={() => setOpenId(null)} className="p-1 rounded-md text-[#64748B] hover:bg-[#F4F7FC]">
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
          <div className="mt-2 flex items-center gap-2 font-mono text-[10.5px]">
            <span className="rounded px-1.5 py-0.5 font-semibold text-white" style={{ background: SEV_COLOR[open.severity] }}>
              {open.severity}
            </span>
            <span className="text-[#102B50]">{open.activeAlertCount} alert{open.activeAlertCount === 1 ? '' : 's'}</span>
            <span className="ml-auto text-[#64748B]">{new Date(open.latestTimestamp).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: false })}</span>
          </div>
          <p className="mt-2 text-[11px] text-[#334155] line-clamp-3">{open.latestActivitySummary}</p>
          {open.relatedCaseId && onOpenCase ? (
            <div className="mt-2.5 grid grid-cols-2 gap-1.5">
              <button type="button" onClick={() => onOpenCase(open.relatedCaseId!)} className="inline-flex items-center justify-center gap-1 rounded-lg bg-[#1769E0] hover:bg-[#1358BF] px-2 py-1.5 text-[11px] font-semibold text-white">
                <FileSearch className="w-3.5 h-3.5" /> Investigate
              </button>
              <button type="button" onClick={() => onOpenCase(open.relatedCaseId!, 'case-observatory')} className="inline-flex items-center justify-center gap-1 rounded-lg border border-[#D4E3FA] bg-[#EFF5FF] px-2 py-1.5 text-[11px] font-semibold text-[#1769E0]">
                <FolderKanban className="w-3.5 h-3.5" /> Case summary
              </button>
              <button type="button" onClick={() => onOpenCase(open.relatedCaseId!, 'inv-fund-map')} className="col-span-2 inline-flex items-center justify-center gap-1 rounded-lg border border-[#E2EAF4] px-2 py-1.5 text-[11px] font-semibold text-[#102B50] hover:bg-[#F4F7FC]">
                Fund map <ArrowRight className="w-3.5 h-3.5" />
              </button>
            </div>
          ) : (
            <p className="mt-2 text-[10.5px] text-[#64748B]">No case linked to this location.</p>
          )}
        </div>
      )}
    </section>
  );
}
