"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";

export interface NetworkMapProfile {
  id: number;
  contact_key: string;
  contact_name: string;
  phone_number?: string | null;
  contact_phone?: string | null;
  multi_labels_json?: string;
  locked_labels_json?: string;
  closeness: number;
  favorability: number;
  interest: number;
  final_trust_score: number;
  final_risk_score: number;
  risk_grade: string;
  signal_count: number;
}

interface Props {
  profiles: NetworkMapProfile[];
  selectedKey?: string;
  onSelectProfile: (contactKey: string) => void;
  ownerLabel?: string;
}

function parseLabels(raw?: string): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

function getRiskPalette(grade: string, riskScore: number) {
  const g = String(grade || "");
  if (g.includes("고위험") || g.includes("위험") || riskScore >= 65) {
    return {
      cardBg: "#2a1219",
      border: "#fb7185",
      dot: "#f43f5e",
      text: "#ffe4e6",
      badgeBg: "#881337",
      badgeText: "#fecdd3",
      edge: "rgba(244,63,94,0.38)",
      edgeActive: "#fb7185",
    };
  }
  if (g.includes("주의") || riskScore >= 40) {
    return {
      cardBg: "#291d0c",
      border: "#fbbf24",
      dot: "#f59e0b",
      text: "#fef3c7",
      badgeBg: "#78350f",
      badgeText: "#fde68a",
      edge: "rgba(245,158,11,0.34)",
      edgeActive: "#fbbf24",
    };
  }
  return {
    cardBg: "#0d2420",
    border: "#34d399",
    dot: "#10b981",
    text: "#ecfdf5",
    badgeBg: "#065f46",
    badgeText: "#a7f3d0",
    edge: "rgba(16,185,129,0.28)",
    edgeActive: "#34d399",
  };
}

export function RelationshipNetworkMap({
  profiles,
  selectedKey,
  onSelectProfile,
  ownerLabel = "나 (대표)",
}: Props) {
  const [filterMode, setFilterMode] = useState<"ALL" | "RISK" | "TRUST" | "TAG">("ALL");
  const [activeTag, setActiveTag] = useState<string>("");
  const [search, setSearch] = useState("");
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [isFullscreen, setIsFullscreen] = useState(false);
  const canvasWrapRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{ dragging: boolean; startX: number; startY: number; origX: number; origY: number }>({
    dragging: false,
    startX: 0,
    startY: 0,
    origX: 0,
    origY: 0,
  });

  const allTags = useMemo(() => {
    const set = new Set<string>();
    for (const p of profiles) {
      for (const t of [...parseLabels(p.locked_labels_json), ...parseLabels(p.multi_labels_json)]) {
        if (t) set.add(t);
      }
    }
    return Array.from(set).slice(0, 10);
  }, [profiles]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return profiles
      .filter((p) => {
        const ph = p.phone_number || p.contact_phone || "";
        if (q && !p.contact_name.toLowerCase().includes(q) && !ph.includes(q)) return false;
        if (filterMode === "RISK") return p.final_risk_score >= 40 || /주의|위험/.test(p.risk_grade || "");
        if (filterMode === "TRUST") return p.final_trust_score >= 65 && p.final_risk_score < 40;
        if (filterMode === "TAG" && activeTag) {
          const tags = [...parseLabels(p.locked_labels_json), ...parseLabels(p.multi_labels_json)];
          return tags.includes(activeTag);
        }
        return true;
      })
      .sort((a, b) => {
        const scoreA = a.final_risk_score * 0.4 + a.final_trust_score * 0.6 + (a.signal_count || 0) * 3;
        const scoreB = b.final_risk_score * 0.4 + b.final_trust_score * 0.6 + (b.signal_count || 0) * 3;
        return scoreB - scoreA;
      })
      .slice(0, 42);
  }, [profiles, filterMode, activeTag, search]);

  useEffect(() => {
    const el = canvasWrapRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const step = e.deltaY < 0 ? 0.12 : -0.12;
      setZoom((z) => Math.max(0.5, Math.min(2.6, Number((z + step).toFixed(2)))));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [filtered.length, isFullscreen]);

  useEffect(() => {
    if (!isFullscreen) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setIsFullscreen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [isFullscreen]);

  const width = 1160;
  const height = 680;
  const cx = width / 2;
  const cy = height / 2;

  const rings = [
    { capacity: 8, rx: 205, ry: 122, label: "1권역 · 핵심 측근" },
    { capacity: 14, rx: 355, ry: 210, label: "2권역 · 주요 거래" },
    { capacity: 20, rx: 495, ry: 292, label: "3권역 · 일반 · 확장" },
  ];

  const nodes = useMemo(() => {
    const result: Array<{
      profile: NetworkMapProfile;
      x: number;
      y: number;
      pillW: number;
      pillH: number;
      tags: string[];
      displayName: string;
    }> = [];

    let cursor = 0;
    rings.forEach((ring, ringIdx) => {
      const slice = filtered.slice(cursor, cursor + ring.capacity);
      cursor += slice.length;
      if (slice.length === 0) return;

      const phaseOffset = ringIdx * (Math.PI / Math.max(6, slice.length));
      slice.forEach((p, idx) => {
        const angle = (idx / slice.length) * Math.PI * 2 - Math.PI / 2 + phaseOffset;
        const x = cx + Math.cos(angle) * ring.rx;
        const y = cy + Math.sin(angle) * ring.ry;
        const cleanName = p.contact_name.trim();
        const displayName = cleanName.length > 9 ? `${cleanName.slice(0, 9)}…` : cleanName;
        const pillW = Math.max(106, Math.min(144, 62 + displayName.length * 8.5));
        const pillH = 30;
        const tags = Array.from(new Set([...parseLabels(p.locked_labels_json), ...parseLabels(p.multi_labels_json)]));
        result.push({ profile: p, x, y, pillW, pillH, tags, displayName });
      });
    });

    return result;
  }, [filtered, cx, cy]);

  const hoveredNode = useMemo(
    () => nodes.find((n) => n.profile.contact_key === hoveredKey) || null,
    [nodes, hoveredKey]
  );

  const relatedKeys = useMemo(() => {
    if (!hoveredNode) return new Set<string>();
    const set = new Set<string>([hoveredNode.profile.contact_key]);
    if (hoveredNode.tags.length > 0) {
      for (const n of nodes) {
        if (n.tags.some((t) => hoveredNode.tags.includes(t))) set.add(n.profile.contact_key);
      }
    }
    return set;
  }, [hoveredNode, nodes]);

  const handleMouseDown = (e: React.MouseEvent<SVGSVGElement>) => {
    if ((e.target as HTMLElement)?.closest("[data-node='true']")) return;
    dragRef.current = { dragging: true, startX: e.clientX, startY: e.clientY, origX: pan.x, origY: pan.y };
  };

  const handleMouseMove = (e: React.MouseEvent<SVGSVGElement>) => {
    if (!dragRef.current.dragging) return;
    setPan({
      x: dragRef.current.origX + (e.clientX - dragRef.current.startX) / zoom,
      y: dragRef.current.origY + (e.clientY - dragRef.current.startY) / zoom,
    });
  };

  const handleMouseUp = () => {
    dragRef.current.dragging = false;
  };

  return (
    <div
      className={
        isFullscreen
          ? "fixed inset-0 z-50 flex flex-col bg-slate-950 p-5 text-slate-100"
          : "rounded-2xl border border-slate-800 bg-slate-900/80 p-5 text-slate-100"
      }
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-sm font-extrabold text-white">🗺️ 전체 인맥 관계도 (인터랙티브 네트워크 맵)</h3>
          <p className="mt-0.5 text-xs text-slate-400">
            중심(나)에서 가까울수록 핵심 인맥입니다. 마우스를 올리면 연관 관계가 강조되고, 카드를 클릭하면 상세 분석으로 이동합니다.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {(
            [
              { id: "ALL", label: `전체 (${profiles.length})` },
              { id: "TRUST", label: "💎 핵심 신뢰" },
              { id: "RISK", label: "🚨 주의·고위험" },
            ] as const
          ).map((btn) => (
            <button
              key={btn.id}
              onClick={() => {
                setFilterMode(btn.id);
                setActiveTag("");
              }}
              className={`rounded-lg border px-3 py-1 text-xs font-bold transition ${
                filterMode === btn.id
                  ? "border-sky-400 bg-sky-500/20 text-sky-200"
                  : "border-slate-700 bg-slate-950 text-slate-300 hover:bg-slate-800"
              }`}
            >
              {btn.label}
            </button>
          ))}
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="이름·번호 검색..."
            className="w-36 rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1 text-xs text-white placeholder:text-slate-500"
          />
          <div className="flex items-center overflow-hidden rounded-lg border border-slate-700 bg-slate-950 text-xs font-bold text-slate-300">
            <button
              type="button"
              onClick={() => setZoom((z) => Math.max(0.7, Number((z - 0.15).toFixed(2))))}
              className="px-2 py-1 hover:bg-slate-800"
            >
              −
            </button>
            <button
              type="button"
              onClick={() => {
                setZoom(1);
                setPan({ x: 0, y: 0 });
              }}
              className="border-x border-slate-800 px-2 py-1 text-[11px] hover:bg-slate-800"
            >
              {Math.round(zoom * 100)}%
            </button>
            <button
              type="button"
              onClick={() => setZoom((z) => Math.min(2.6, Number((z + 0.15).toFixed(2))))}
              className="px-2 py-1 hover:bg-slate-800"
            >
              +
            </button>
          </div>
          <button
            type="button"
            onClick={() => setIsFullscreen((v) => !v)}
            className={`rounded-lg border px-2.5 py-1 text-xs font-bold transition ${
              isFullscreen
                ? "border-rose-500/50 bg-rose-500/20 text-rose-200 hover:bg-rose-500/30"
                : "border-sky-500/40 bg-sky-500/10 text-sky-300 hover:bg-sky-500/20"
            }`}
          >
            {isFullscreen ? "✕ 닫기 (Esc)" : "⛶ 전체화면"}
          </button>
        </div>
      </div>

      {allTags.length > 0 && (
        <div className="mt-2.5 flex flex-wrap gap-1.5">
          {allTags.map((tag) => (
            <button
              key={tag}
              onClick={() => {
                setFilterMode("TAG");
                setActiveTag(tag);
              }}
              className={`rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${
                filterMode === "TAG" && activeTag === tag
                  ? "border-amber-400 bg-amber-500/20 text-amber-200"
                  : "border-slate-800 bg-slate-950 text-slate-400 hover:text-slate-200"
              }`}
            >
              #{tag}
            </button>
          ))}
        </div>
      )}

      {filtered.length === 0 ? (
        <div className="mt-4 rounded-xl border border-dashed border-slate-800 bg-slate-950/60 p-12 text-center text-xs text-slate-400">
          표시할 프로필이 없습니다. 상단의 <strong>🔄 기존 데이터 소급 분석</strong> 버튼을 눌러 기존 대화·업무 이력으로 전체 관계도를 자동 생성해 보세요.
        </div>
      ) : (
        <div
          ref={canvasWrapRef}
          className={`relative mt-4 overflow-hidden rounded-xl border border-slate-800 bg-slate-950 ${
            isFullscreen ? "flex-1 min-h-0" : ""
          }`}
        >
          <svg
            viewBox={`0 0 ${width} ${height}`}
            className={`${isFullscreen ? "h-full" : "h-[580px]"} w-full cursor-grab select-none active:cursor-grabbing`}
            onMouseDown={handleMouseDown}
            onMouseMove={handleMouseMove}
            onMouseUp={handleMouseUp}
            onMouseLeave={handleMouseUp}
          >
            <g transform={`translate(${cx + pan.x * zoom}, ${cy + pan.y * zoom}) scale(${zoom}) translate(${-cx}, ${-cy})`}>
              {rings.map((ring, idx) => (
                <g key={ring.label}>
                  <ellipse
                    cx={cx}
                    cy={cy}
                    rx={ring.rx}
                    ry={ring.ry}
                    fill="none"
                    stroke="rgba(148,163,184,0.14)"
                    strokeDasharray={idx === 0 ? "0" : "5 5"}
                    strokeWidth={1.2}
                  />
                  <text
                    x={cx}
                    y={cy - ring.ry - 6}
                    textAnchor="middle"
                    fill="rgba(148,163,184,0.5)"
                    fontSize={10}
                    fontWeight={700}
                  >
                    {ring.label}
                  </text>
                </g>
              ))}

              {nodes.map((n) => {
                const pal = getRiskPalette(n.profile.risk_grade, n.profile.final_risk_score);
                const isDirectFocus = hoveredKey === n.profile.contact_key || selectedKey === n.profile.contact_key;
                const isRelated = !hoveredKey || relatedKeys.has(n.profile.contact_key);
                return (
                  <line
                    key={`edge-${n.profile.id}`}
                    x1={cx}
                    y1={cy}
                    x2={n.x}
                    y2={n.y}
                    stroke={isDirectFocus ? pal.edgeActive : pal.edge}
                    strokeWidth={isDirectFocus ? 2.6 : 1.2}
                    opacity={isRelated ? 1 : 0.16}
                  />
                );
              })}

              <g>
                <circle cx={cx} cy={cy} r={42} fill="#4f46e5" stroke="#818cf8" strokeWidth={5} />
                <text x={cx} y={cy - 4} textAnchor="middle" fill="#ffffff" fontSize={15} fontWeight={800}>
                  👑
                </text>
                <text x={cx} y={cy + 15} textAnchor="middle" fill="#ffffff" fontSize={11.5} fontWeight={800}>
                  {ownerLabel}
                </text>
              </g>

              {nodes.map((n) => {
                const pal = getRiskPalette(n.profile.risk_grade, n.profile.final_risk_score);
                const isSelected = selectedKey === n.profile.contact_key;
                const isHovered = hoveredKey === n.profile.contact_key;
                const isDimmed = Boolean(hoveredKey && !relatedKeys.has(n.profile.contact_key));
                const left = n.x - n.pillW / 2;
                const top = n.y - n.pillH / 2;
                return (
                  <g
                    key={n.profile.id}
                    data-node="true"
                    className="cursor-pointer transition-opacity duration-150"
                    opacity={isDimmed ? 0.24 : 1}
                    onClick={() => {
                      setIsFullscreen(false);
                      onSelectProfile(n.profile.contact_key);
                    }}
                    onMouseEnter={() => setHoveredKey(n.profile.contact_key)}
                    onMouseLeave={() => setHoveredKey(null)}
                  >
                    <rect
                      x={left}
                      y={top}
                      width={n.pillW}
                      height={n.pillH}
                      rx={15}
                      fill={pal.cardBg}
                      stroke={isSelected || isHovered ? "#38bdf8" : pal.border}
                      strokeWidth={isSelected || isHovered ? 2.4 : 1.4}
                    />
                    <circle cx={left + 12} cy={n.y} r={4} fill={pal.dot} />
                    <text x={left + 21} y={n.y + 4} textAnchor="start" fill={pal.text} fontSize={11} fontWeight={700}>
                      {n.displayName}
                    </text>
                    <rect x={left + n.pillW - 28} y={top + 5} width={23} height={20} rx={10} fill={pal.badgeBg} />
                    <text
                      x={left + n.pillW - 16.5}
                      y={n.y + 3.5}
                      textAnchor="middle"
                      fill={pal.badgeText}
                      fontSize={9.5}
                      fontWeight={800}
                    >
                      {n.profile.final_trust_score}
                    </text>
                  </g>
                );
              })}
            </g>
          </svg>

          <div className="absolute bottom-3 left-3 right-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-700 bg-slate-900/95 px-4 py-2.5 text-xs text-slate-100">
            {hoveredNode ? (
              <>
                <div className="flex items-center gap-2">
                  <strong className="text-sm">{hoveredNode.profile.contact_name}</strong>
                  <span className="rounded-full bg-sky-500/20 px-2 py-0.5 text-[11px] font-bold text-sky-300">
                    {hoveredNode.profile.risk_grade}
                  </span>
                </div>
                <div className="flex items-center gap-3 text-[11px]">
                  <span>신뢰 <strong>{hoveredNode.profile.final_trust_score}</strong></span>
                  <span>위험 <strong>{hoveredNode.profile.final_risk_score}</strong></span>
                  <span>누적 <strong>{hoveredNode.profile.signal_count}건</strong></span>
                  <span className="font-bold text-sky-400">클릭하여 상세 보기 →</span>
                </div>
              </>
            ) : (
              <div className="flex w-full items-center justify-between text-[11px] text-slate-400">
                <span>💡 마우스 휠로 확대·축소, 빈 배경 드래그로 이동, 우측 상단 <strong>⛶ 전체화면</strong>으로 넓게 볼 수 있습니다.</span>
                <span>표시 중: <strong>{nodes.length}명</strong> / 전체 {profiles.length}명</span>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
