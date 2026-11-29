"use client";

import React, { useMemo, useState } from "react";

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

function getRiskColor(grade: string, riskScore: number) {
  const g = String(grade || "");
  if (g.includes("고위험") || g.includes("위험") || riskScore >= 65) {
    return {
      fill: "#be123c",
      stroke: "#fb7185",
      text: "#fff1f2",
      edge: "rgba(244,63,94,0.45)",
    };
  }
  if (g.includes("주의") || riskScore >= 40) {
    return {
      fill: "#b45309",
      stroke: "#fbbf24",
      text: "#fffbeb",
      edge: "rgba(245,158,11,0.42)",
    };
  }
  return {
    fill: "#047857",
    stroke: "#34d399",
    text: "#ecfdf5",
    edge: "rgba(16,185,129,0.35)",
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
      .slice(0, 40);
  }, [profiles, filterMode, activeTag, search]);

  const width = 900;
  const height = 560;
  const cx = width / 2;
  const cy = height / 2;

  const nodes = useMemo(() => {
    const count = filtered.length;
    return filtered.map((p, idx) => {
      const angle = (idx / Math.max(1, count)) * Math.PI * 2 - Math.PI / 2;
      const closenessNorm = Math.max(0, Math.min(100, (p.closeness + p.final_trust_score) / 2));
      const ringJitter = (idx % 3) * 18;
      const radius = Math.max(98, Math.min(245, 240 - closenessNorm * 1.35 + ringJitter));
      const x = cx + Math.cos(angle) * radius;
      const y = cy + Math.sin(angle) * radius;
      const nodeR = Math.max(18, Math.min(30, 17 + Math.log2((p.signal_count || 1) + 1) * 4));
      const tags = Array.from(new Set([...parseLabels(p.locked_labels_json), ...parseLabels(p.multi_labels_json)]));
      return { profile: p, x, y, r: nodeR, tags };
    });
  }, [filtered, cx, cy]);

  const peerEdges = useMemo(() => {
    const edges: { x1: number; y1: number; x2: number; y2: number }[] = [];
    for (let i = 0; i < nodes.length && edges.length < 30; i++) {
      for (let j = i + 1; j < nodes.length && edges.length < 30; j++) {
        if (nodes[i].tags.some((t) => nodes[j].tags.includes(t))) {
          edges.push({ x1: nodes[i].x, y1: nodes[i].y, x2: nodes[j].x, y2: nodes[j].y });
        }
      }
    }
    return edges;
  }, [nodes]);

  const hoveredNode = useMemo(
    () => nodes.find((n) => n.profile.contact_key === hoveredKey) || null,
    [nodes, hoveredKey]
  );

  return (
    <div className="rounded-2xl border border-slate-800 bg-slate-900/80 p-5 text-slate-100">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-sm font-extrabold text-white">
            🗺️ 전체 인맥 관계도 (인터랙티브 네트워크 맵)
          </h3>
          <p className="mt-0.5 text-xs text-slate-400">
            중심에 가까울수록 친밀·신뢰도가 높고, 원이 클수록 누적 대화 이력이 많습니다. 노드를 클릭하면 상세 프로필로 이동합니다.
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
            className="w-40 rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1 text-xs text-white placeholder:text-slate-500"
          />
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
        <div className="relative mt-4 overflow-hidden rounded-xl border border-slate-800 bg-slate-950">
          <svg viewBox={`0 0 ${width} ${height}`} className="h-[460px] w-full select-none">
            {[110, 175, 240].map((r, i) => (
              <circle
                key={r}
                cx={cx}
                cy={cy}
                r={r}
                fill="none"
                stroke="rgba(148,163,184,0.14)"
                strokeDasharray={i === 0 ? "0" : "4 4"}
              />
            ))}
            {peerEdges.map((e, i) => (
              <line
                key={`peer-${i}`}
                x1={e.x1}
                y1={e.y1}
                x2={e.x2}
                y2={e.y2}
                stroke="rgba(99,102,241,0.22)"
                strokeWidth={1}
                strokeDasharray="3 3"
              />
            ))}
            {nodes.map((n) => {
              const col = getRiskColor(n.profile.risk_grade, n.profile.final_risk_score);
              const isFocus = hoveredKey === n.profile.contact_key || selectedKey === n.profile.contact_key;
              return (
                <line
                  key={`edge-${n.profile.id}`}
                  x1={cx}
                  y1={cy}
                  x2={n.x}
                  y2={n.y}
                  stroke={isFocus ? col.stroke : col.edge}
                  strokeWidth={isFocus ? 2.5 : Math.max(1.2, Math.min(3, (n.profile.signal_count || 1) / 3))}
                />
              );
            })}
            <g>
              <circle cx={cx} cy={cy} r={36} fill="#4f46e5" stroke="#a5b4fc" strokeWidth={4} />
              <text x={cx} y={cy - 2} textAnchor="middle" fill="#ffffff" fontSize={12} fontWeight={800}>
                👑
              </text>
              <text x={cx} y={cy + 14} textAnchor="middle" fill="#ffffff" fontSize={10.5} fontWeight={700}>
                {ownerLabel}
              </text>
            </g>
            {nodes.map((n) => {
              const col = getRiskColor(n.profile.risk_grade, n.profile.final_risk_score);
              const isSelected = selectedKey === n.profile.contact_key;
              const isHovered = hoveredKey === n.profile.contact_key;
              const displayName =
                n.profile.contact_name.length > 7
                  ? `${n.profile.contact_name.slice(0, 7)}…`
                  : n.profile.contact_name;
              return (
                <g
                  key={n.profile.id}
                  className="cursor-pointer"
                  onClick={() => onSelectProfile(n.profile.contact_key)}
                  onMouseEnter={() => setHoveredKey(n.profile.contact_key)}
                  onMouseLeave={() => setHoveredKey(null)}
                >
                  <circle
                    cx={n.x}
                    cy={n.y}
                    r={isHovered || isSelected ? n.r + 3 : n.r}
                    fill={col.fill}
                    stroke={isSelected ? "#38bdf8" : col.stroke}
                    strokeWidth={isSelected || isHovered ? 3 : 2}
                  />
                  <text x={n.x} y={n.y + 3} textAnchor="middle" fill={col.text} fontSize={10.5} fontWeight={800}>
                    {displayName}
                  </text>
                  <text
                    x={n.x}
                    y={n.y + n.r + 13}
                    textAnchor="middle"
                    fill="#94a3b8"
                    fontSize={9.5}
                    fontWeight={600}
                  >
                    신뢰 {n.profile.final_trust_score} · 위험 {n.profile.final_risk_score}
                  </text>
                </g>
              );
            })}
          </svg>
          {hoveredNode && (
            <div className="absolute bottom-3 left-3 right-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-700 bg-slate-900/95 px-3.5 py-2 text-xs text-slate-100">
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
            </div>
          )}
        </div>
      )}
    </div>
  );
}
