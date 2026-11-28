"use client";

import React from "react";
import {
  AlertCircle,
  ArrowRight,
  CheckCircle2,
  RefreshCw,
  ShieldCheck,
  X,
} from "lucide-react";

interface WorkspaceAuthBannerProps {
  scopeStatus: string;
  sourceMode: string;
  analyzing: boolean;
  isGrantingScope: boolean;
  handleGrantWorkspaceScopes: () => void;
  error: string | null;
  deployFailureKind: string | null;
  deployErrorUi: { title: string; hint: string; tone: string } | null;
  showScopePrompt: boolean;
  setShowScopePrompt: (v: boolean) => void;
}

export function WorkspaceAuthBanner({
  scopeStatus,
  sourceMode,
  analyzing,
  isGrantingScope,
  handleGrantWorkspaceScopes,
  error,
  deployFailureKind,
  deployErrorUi,
  showScopePrompt,
  setShowScopePrompt,
}: WorkspaceAuthBannerProps) {
  return (
    <>
      {/* Google Workspace 권한 상태 실시간 인디케이터 */}
      {scopeStatus === "granted" ? (
        <div className="px-3.5 py-2 bg-emerald-50 border border-emerald-200/80 rounded-2xl flex items-center justify-between gap-2 text-emerald-800 text-xs font-bold shadow-2xs">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
            <span>
              {sourceMode === "NEW_SHEET"
                ? "Google 계정 로그인 완료 • AI 새 시트 자동 설계 모드"
                : "Google 드라이브·스프레드시트 래핑 권한: 정상 승인됨"}
            </span>
          </div>
          <span className="text-[10px] font-black px-2 py-0.5 rounded-full bg-emerald-200/70 text-emerald-800">
            {sourceMode === "NEW_SHEET" ? "자동 설계 활성" : "래핑 완료"}
          </span>
        </div>
      ) : scopeStatus === "needed" ? (
        <div
          className={`px-3.5 py-2 rounded-2xl flex items-center justify-between gap-2 text-xs font-bold shadow-2xs border ${
            sourceMode === "NEW_SHEET" || sourceMode === "EXCEL_UPLOAD"
              ? "bg-sky-50 border-sky-200/80 text-sky-950"
              : "bg-amber-50 border-amber-200/80 text-amber-900"
          }`}
        >
          <div className="flex items-center gap-2 min-w-0">
            <AlertCircle
              className={`w-4 h-4 shrink-0 ${
                sourceMode === "NEW_SHEET" || sourceMode === "EXCEL_UPLOAD"
                  ? "text-sky-600"
                  : "text-amber-600"
              }`}
            />
            <span className="leading-snug">
              {sourceMode === "NEW_SHEET" || sourceMode === "EXCEL_UPLOAD"
                ? analyzing
                  ? "AI 시트 설계 분석은 진행 중입니다. 구글 시트 자동 생성·코드 배포 직전에 드라이브/시트 권한이 필요합니다."
                  : "AI 설계·분석은 지금 가능합니다. 구글 시트 자동 생성·Apps Script 배포 전에 드라이브/시트 권한을 승인해 주세요."
                : "구글 시트 래핑 권한 승인이 필요합니다."}
            </span>
          </div>
          <button
            type="button"
            onClick={handleGrantWorkspaceScopes}
            disabled={isGrantingScope || analyzing}
            className={`px-2.5 py-1 text-white rounded-xl text-[11px] font-black transition-all shadow-xs cursor-pointer flex items-center gap-1 shrink-0 disabled:opacity-60 ${
              sourceMode === "NEW_SHEET" || sourceMode === "EXCEL_UPLOAD"
                ? "bg-sky-600 hover:bg-sky-700"
                : "bg-amber-600 hover:bg-amber-700"
            }`}
          >
            <ShieldCheck className="w-3.5 h-3.5" />
            <span>{isGrantingScope ? "이동 중..." : "1초 권한 승인하기"}</span>
          </button>
        </div>
      ) : null}

      {error && deployErrorUi && (() => {
        const toneClass =
          deployErrorUi.tone === "amber"
            ? "bg-amber-50 border-amber-200 text-amber-900"
            : deployErrorUi.tone === "sky"
              ? "bg-sky-50 border-sky-200 text-sky-900"
              : "bg-rose-50 border-rose-200 text-rose-700";
        return (
          <div className={`p-3 border rounded-2xl text-xs font-bold space-y-1.5 ${toneClass}`}>
            <div className="flex items-center gap-2">
              <AlertCircle className="w-4 h-4 shrink-0" />
              <span className="font-extrabold">{deployErrorUi.title}</span>
              {deployFailureKind === "ai_syntax" && (
                <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-amber-200/80 text-amber-950">
                  AI 코드
                </span>
              )}
            </div>
            <p className="text-[11px] font-semibold leading-relaxed opacity-90">{deployErrorUi.hint}</p>
            <p className="text-[11px] font-mono font-normal whitespace-pre-wrap break-words opacity-80">
              {error}
            </p>
          </div>
        );
      })()}

      {/* 🔐 권한 안내 및 추가 요청 배너 (점진적 권한 요청 UX) */}
      {showScopePrompt && (
        <div className="p-4 bg-gradient-to-r from-indigo-50 via-purple-50 to-emerald-50 border-2 border-indigo-200/80 rounded-2xl space-y-2.5 animate-in fade-in duration-200 shadow-sm">
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-start gap-2.5">
              <div className="p-2 bg-indigo-600 text-white rounded-xl shadow-xs shrink-0 mt-0.5">
                <ShieldCheck className="w-4 h-4" />
              </div>
              <div className="space-y-1">
                <h4 className="font-extrabold text-xs text-indigo-950 flex items-center gap-1.5">
                  <span>Google 스프레드시트 래핑 및 드라이브 권한 안내</span>
                  <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-indigo-200/80 text-indigo-800">
                    최소 권한 보호
                  </span>
                </h4>
                <p className="text-[11px] text-indigo-900/80 leading-relaxed">
                  회원가입 시점에는 보안을 위해 최소 권한(이메일)만 수집되었습니다.<br />
                  내 구글 시트를 직접 래핑하거나 자동 생성된 시트에 Apps Script 코드를 배포하기 위해{" "}
                  <strong>스프레드시트/드라이브 파일 권한</strong>을 추가로 승인해 주세요.
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setShowScopePrompt(false)}
              className="text-slate-400 hover:text-slate-600 p-1 rounded-lg cursor-pointer shrink-0"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
          <div className="flex items-center justify-end gap-2 pt-1 border-t border-indigo-100/80">
            <button
              type="button"
              onClick={() => setShowScopePrompt(false)}
              className="px-3 py-1.5 text-[11px] font-bold text-slate-500 hover:text-slate-700 hover:bg-white/60 rounded-xl transition-all cursor-pointer"
            >
              나중에 하기
            </button>
            <button
              type="button"
              onClick={handleGrantWorkspaceScopes}
              disabled={isGrantingScope}
              className="px-4 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white text-[11px] font-extrabold rounded-xl transition-all shadow-xs flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              {isGrantingScope ? (
                <>
                  <RefreshCw className="w-3 h-3 animate-spin" />
                  <span>Google 동의창 이동 중...</span>
                </>
              ) : (
                <>
                  <ShieldCheck className="w-3.5 h-3.5" />
                  <span>Google 드라이브·시트 권한 승인하기</span>
                  <ArrowRight className="w-3 h-3" />
                </>
              )}
            </button>
          </div>
        </div>
      )}
    </>
  );
}
