"use client";

import React from "react";
import Link from "next/link";

interface VipLockScreenProps {
  tier: string;
  message: string;
}

export function VipLockScreen({ tier, message }: VipLockScreenProps) {
  return (
    <div className="mx-auto max-w-2xl rounded-3xl border border-amber-500/40 bg-gradient-to-b from-slate-900 to-slate-950 p-8 text-center shadow-2xl">
      <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-2xl bg-amber-500/20 text-3xl">
        👑
      </div>
      <h2 className="mt-4 text-2xl font-extrabold text-amber-300">
        초청 VIP (CEO · 최고경영진) 전용 · 관계 코파일럿
      </h2>
      <p className="mt-2 text-sm text-slate-300">{message}</p>
      <div className="mt-2 text-xs text-slate-400">
        현재 요금제 등급: <strong className="text-white">{tier}</strong> · VIP 권한:{" "}
        <strong className="text-amber-300">미승인</strong>
      </div>
      <p className="mt-1 text-[11px] text-slate-500">
        ※ 관계 코파일럿은 FREE·PRO·ENTERPRISE 요금제와 무관하게 별도 초청·승인된 VIP 계정께만 제공됩니다.
      </p>
      <div className="mt-6 grid gap-2.5 text-left text-xs sm:grid-cols-2">
        {[
          "🎙️ 통화 녹음 네이티브 음성 감정 분석",
          "🛡️ AI 상대방 의심 검증 체크리스트 & 자가체크",
          "🌐 언론·공공·SNS 공개 평판 스캔 (동명이인 차단)",
          "✍️ 전화·문자·이메일 발신 전 AI 코칭",
          "🎯 전화 수신 시 5초 대응 전략 오버레이",
          "🔒 분쟁·미수 대응 원클릭 증거 보존 PDF 패키지",
        ].map((feat) => (
          <div
            key={feat}
            className="rounded-xl border border-slate-800 bg-slate-900/70 px-3 py-2.5 text-slate-200"
          >
            {feat}
          </div>
        ))}
      </div>
      <div className="mt-7 flex flex-wrap justify-center gap-3">
        <Link
          href="/dashboard/pricing"
          className="rounded-xl bg-amber-500 px-6 py-2.5 text-sm font-bold text-slate-950 hover:bg-amber-400"
        >
          👑 VIP 등급 업그레이드 안내
        </Link>
        <Link
          href="/contact"
          className="rounded-xl border border-slate-700 bg-slate-900 px-5 py-2.5 text-sm font-semibold text-slate-200 hover:bg-slate-800"
        >
          VIP 승격 문의하기
        </Link>
      </div>
    </div>
  );
}
