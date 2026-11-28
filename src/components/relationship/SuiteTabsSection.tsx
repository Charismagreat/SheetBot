"use client";

import React from "react";
import { apiFetch } from "@/lib/api";

interface SuiteTabsSectionProps {
  activeTab: string;
  suiteData: any;
  setSuiteData: React.Dispatch<React.SetStateAction<any>>;
  busyAction: string | null;
  setBusyAction: (v: string | null) => void;
  showToast: (msg: string) => void;
}

export function SuiteTabsSection({
  activeTab,
  suiteData,
  setSuiteData,
  busyAction,
  setBusyAction,
  showToast,
}: SuiteTabsSectionProps) {
  if (activeTab === "decay") {
    return (
      <div className="mb-6 rounded-2xl border border-amber-500/30 bg-slate-900/80 p-5">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-base font-bold text-amber-300">
              ⏳ 관계 냉각 경보 &amp; 원터치 안부 초안
            </h2>
            <p className="text-xs text-slate-400">
              21일 이상 공백이거나 온도가 하락 중인 주요 인맥과 맞춤 안부 멘트입니다.
            </p>
          </div>
          <button
            onClick={async () => {
              setBusyAction("decay_ai");
              try {
                const r = await apiFetch("/api/user/relationship", {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({ action: "decay_radar", withAiDraft: true }),
                });
                const d = await r.json();
                if (d.success) {
                  setSuiteData((prev: any) => ({ ...(prev || {}), decayRadar: d.decayRadar }));
                  showToast("✨ AI 맞춤 안부 초안이 갱신되었습니다.");
                }
              } finally {
                setBusyAction(null);
              }
            }}
            className="rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-bold text-white"
          >
            {busyAction === "decay_ai" ? "AI 초안 작성 중..." : "✨ AI 맞춤 안부 초안 생성"}
          </button>
        </div>
        <div className="mt-4 space-y-3">
          {(suiteData?.decayRadar?.items || []).length === 0 ? (
            <div className="text-xs text-slate-400">현재 냉각 주의 대상이 없습니다.</div>
          ) : (
            suiteData.decayRadar.items.map((it: any) => (
              <div
                key={it.contactKey}
                className="rounded-xl border border-slate-800 bg-slate-950 p-3.5 text-xs"
              >
                <div className="flex items-center justify-between">
                  <span className="font-bold text-white">
                    {it.contactName}{" "}
                    <span className="text-amber-300">
                      ({it.idleDays}일 공백 · 추세 {it.trend})
                    </span>
                  </span>
                  <button
                    onClick={() => {
                      void navigator.clipboard.writeText(it.draftMessage);
                      showToast("📋 안부 멘트가 복사되었습니다.");
                    }}
                    className="rounded bg-slate-800 px-2.5 py-1 text-[11px] font-bold text-sky-300"
                  >
                    📋 안부 멘트 복사
                  </button>
                </div>
                <p className="mt-2 rounded bg-slate-900 p-2.5 text-slate-200">
                  “{it.draftMessage}”
                </p>
              </div>
            ))
          )}
        </div>
      </div>
    );
  }

  if (activeTab === "network") {
    return (
      <div className="mb-6 grid gap-4 md:grid-cols-2">
        <div className="rounded-2xl border border-rose-500/30 bg-slate-900/80 p-5">
          <h2 className="text-base font-bold text-rose-300">
            🕸️ 연쇄 리스크 경보 (Network Contagion)
          </h2>
          <p className="mt-1 text-xs text-slate-400">
            같은 소속·이메일 도메인 라인에서 고위험 인물이 발견된 연결망입니다.
          </p>
          <div className="mt-3 space-y-2.5">
            {(suiteData?.networkContagion?.contagionAlerts || []).length === 0 ? (
              <div className="text-xs text-slate-400">현재 감지된 연쇄 리스크가 없습니다.</div>
            ) : (
              suiteData.networkContagion.contagionAlerts.map((a: any, i: number) => (
                <div
                  key={i}
                  className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-100"
                >
                  <div className="font-bold">{a.alertMessage}</div>
                  <div className="mt-1 text-[11px] text-rose-200">
                    연계 대상: {a.affectedContacts.map((c: any) => c.contactName).join(", ")}
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
        <div className="rounded-2xl border border-emerald-500/30 bg-slate-900/80 p-5">
          <h2 className="text-base font-bold text-emerald-300">
            🏆 숨은 귀인 (Super Connector TOP 5)
          </h2>
          <p className="mt-1 text-xs text-slate-400">
            대화·메모에서 소개/추천 연결이 가장 많이 포착된 핵심 인맥입니다.
          </p>
          <div className="mt-3 space-y-2">
            {(suiteData?.networkContagion?.superConnectors || []).length === 0 ? (
              <div className="text-xs text-slate-400">아직 집계된 소개 연결 이력이 없습니다.</div>
            ) : (
              suiteData.networkContagion.superConnectors.map((sc: any, idx: number) => (
                <div
                  key={idx}
                  className="flex items-center justify-between rounded-lg bg-slate-950 p-2.5 text-xs"
                >
                  <span className="font-bold text-white">
                    {idx + 1}. {sc.name}
                  </span>
                  <span className="text-emerald-300">{sc.referralCount}건 소개</span>
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    );
  }

  if (activeTab === "roi") {
    return (
      <div className="mb-6 rounded-2xl border border-slate-800 bg-slate-900/80 p-5">
        <h2 className="text-base font-bold text-cyan-300">
          💰 수익성 vs 감정 소모 4분면 매트릭스
        </h2>
        <p className="mt-1 text-xs text-slate-400">
          핵심 VIP({suiteData?.roiMatrix?.vipCount ?? 0}명) vs 에너지 뱀파이어 주의(
          {suiteData?.roiMatrix?.vampireCount ?? 0}명)
        </p>
        <div className="mt-4 grid gap-3 sm:grid-cols-2">
          {["핵심 VIP", "고수익·고스트레스 관리", "안정 유지", "에너지 뱀파이어 주의"].map((q) => {
            const list = (suiteData?.roiMatrix?.points || []).filter((p: any) => p.quadrant === q);
            return (
              <div key={q} className="rounded-xl border border-slate-800 bg-slate-950 p-3.5">
                <div className="mb-2 text-xs font-bold text-white">
                  {q} ({list.length}명)
                </div>
                <div className="space-y-1.5">
                  {list.slice(0, 6).map((p: any) => (
                    <div key={p.contactKey} className="flex justify-between text-[11px] text-slate-300">
                      <span>{p.contactName}</span>
                      <span>
                        수익 {p.roiScore} / 감정비용 {p.emotionalCost}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    );
  }

  if (activeTab === "mirror") {
    return (
      <div className="mb-6 rounded-2xl border border-violet-500/30 bg-slate-900/80 p-5">
        <h2 className="text-base font-bold text-violet-300">
          🪞 이용자 본인 소통 패턴 미러링 (Self-Coaching)
        </h2>
        <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-4 text-xs">
          <div className="rounded-xl bg-slate-950 p-3">
            <div className="text-slate-400">분석된 소통</div>
            <div className="mt-1 text-lg font-bold text-white">
              {suiteData?.selfMirror?.analyzedSignalCount ?? 0}건
            </div>
          </div>
          <div className="rounded-xl bg-slate-950 p-3">
            <div className="text-slate-400">주간 평균 우호도</div>
            <div className="mt-1 text-lg font-bold text-emerald-300">
              {suiteData?.selfMirror?.daytimeAvgFav ?? 0}
            </div>
          </div>
          <div className="rounded-xl bg-slate-950 p-3">
            <div className="text-slate-400">야간(18시+) 우호도</div>
            <div className="mt-1 text-lg font-bold text-amber-300">
              {suiteData?.selfMirror?.eveningAvgFav ?? 0}
            </div>
          </div>
          <div className="rounded-xl bg-slate-950 p-3">
            <div className="text-slate-400">완료된 자가 검증</div>
            <div className="mt-1 text-lg font-bold text-sky-300">
              {suiteData?.selfMirror?.completedVerifications ?? 0}건
            </div>
          </div>
        </div>
        <div className="mt-4 space-y-2">
          {(suiteData?.selfMirror?.insights || []).map((ins: string, idx: number) => (
            <div
              key={idx}
              className="rounded-xl border border-slate-800 bg-slate-950 p-3 text-xs text-slate-200"
            >
              {ins}
            </div>
          ))}
        </div>
      </div>
    );
  }

  return null;
}
