"use client";

import React from "react";
import { CheckCircle2, Code, Copy, ExternalLink, Globe, Star } from "lucide-react";
import { apiFetch } from "@/lib/api";
import WrapSuccessCard from "@/components/WrapSuccessCard";

interface DeployCompleteStepProps {
  generatedResult: any;
  sheetUrl: string;
  projectName: string;
  copiedWebappUrl: boolean;
  setCopiedWebappUrl: (v: boolean) => void;
  inlineFeedbackSent: boolean;
  setInlineFeedbackSent: (v: boolean) => void;
  inlineRating: number;
  setInlineRating: (v: number) => void;
  inlineComment: string;
  setInlineComment: (v: string) => void;
  inlineSubmitting: boolean;
  setInlineSubmitting: (v: boolean) => void;
  handleComplete: () => void;
}

export function DeployCompleteStep({
  generatedResult,
  sheetUrl,
  projectName,
  copiedWebappUrl,
  setCopiedWebappUrl,
  inlineFeedbackSent,
  setInlineFeedbackSent,
  inlineRating,
  setInlineRating,
  inlineComment,
  setInlineComment,
  inlineSubmitting,
  setInlineSubmitting,
  handleComplete,
}: DeployCompleteStepProps) {
  return (
    <div className="space-y-4 text-xs">
      <div className="p-4 bg-emerald-50/80 border border-emerald-200 rounded-2xl space-y-2">
        <div className="flex items-center gap-2 text-emerald-800 font-extrabold text-sm">
          <CheckCircle2 className="w-5 h-5 text-emerald-600" />
          <span>Google 스프레드시트 바인딩 및 스크립트 배포 완료!</span>
        </div>
        <p className="text-emerald-950 font-medium leading-relaxed">
          SheetBot 셸 래핑 후{" "}
          <code className="font-mono bg-white px-1.5 py-0.5 rounded text-emerald-700">
            UserAutomation.gs
          </code>
          가 구글 Apps Script 프로젝트에 배포되었습니다.
        </p>
        {(generatedResult?.wrapTokens || generatedResult?.updateTokens) && (
          <div className="flex flex-wrap gap-1.5 pt-1">
            {generatedResult?.wrapTokens?.deducted > 0 && (
              <span className="text-[10px] font-bold text-emerald-800 bg-white px-2 py-0.5 rounded-full border border-emerald-200">
                래핑 −{generatedResult.wrapTokens.deducted.toLocaleString()} 토큰
              </span>
            )}
            {generatedResult?.updateTokens?.deducted > 0 && (
              <span className="text-[10px] font-bold text-sky-800 bg-white px-2 py-0.5 rounded-full border border-sky-200">
                배포 −{generatedResult.updateTokens.deducted.toLocaleString()} 토큰
              </span>
            )}
          </div>
        )}
      </div>

      {generatedResult?.agentBridgeUrl && (
        <WrapSuccessCard
          embedded
          bridgeUrl={generatedResult.agentBridgeUrl}
          sheetUrl={
            generatedResult?.project?.sheetUrl ||
            generatedResult?.project?.spreadsheetUrl ||
            sheetUrl
          }
          promptTemplate={generatedResult.agentPromptTemplate}
          projectName={projectName}
          wrapTokens={generatedResult.wrapTokens}
          idempotentReplay={generatedResult.idempotentWrapReplay}
        />
      )}

      {generatedResult?.summary && (
        <div className="p-3 bg-slate-50 border border-slate-200 rounded-xl space-y-1">
          <span className="font-bold text-slate-400 text-[10px] block">구현 기능 요약</span>
          <p className="font-bold text-slate-800">{generatedResult.summary}</p>
        </div>
      )}

      {generatedResult?.features && generatedResult.features.length > 0 && (
        <div className="space-y-1.5">
          <span className="font-bold text-slate-400 text-[10px] block">주요 탑재 기능 목록</span>
          <ul className="space-y-1">
            {generatedResult.features.map((feat: string, i: number) => (
              <li key={i} className="flex items-center gap-2 text-slate-700 font-medium">
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 shrink-0" />
                <span>{feat}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* 스크립트 코드 미리보기 */}
      <div className="space-y-1.5">
        <div className="flex items-center justify-between">
          <span className="font-bold text-slate-400 text-[10px] flex items-center gap-1">
            <Code className="w-3.5 h-3.5 text-slate-500" />
            <span>생성된 UserAutomation.gs 미리보기</span>
          </span>
          {generatedResult?.project?.scriptUrl && (
            <a
              href={generatedResult.project.scriptUrl}
              target="_blank"
              rel="noreferrer"
              className="text-emerald-600 hover:underline text-[11px] font-bold"
            >
              Google 스크립트 에디터에서 보기 →
            </a>
          )}
        </div>
        <pre className="p-3 bg-slate-900 text-emerald-300 font-mono text-[11px] rounded-2xl max-h-40 overflow-y-auto whitespace-pre-wrap leading-relaxed border border-slate-800">
          {generatedResult?.scriptCode}
        </pre>
      </div>

      {/* 🌐 일반 대중 배포용 독립 웹페이지 URL 카드 */}
      {generatedResult?.project?.webappUrl && (
        <div className="p-3.5 bg-sky-50/90 border border-sky-200 rounded-2xl space-y-2">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <div className="w-6 h-6 rounded-lg bg-sky-600 text-white flex items-center justify-center shadow-sm">
                <Globe className="w-3.5 h-3.5" />
              </div>
              <span className="font-extrabold text-sky-900 text-xs">
                🌐 일반 대중 배포용 독립 웹페이지 발급 완료!
              </span>
            </div>
            <span className="text-[10px] font-bold text-sky-700 bg-sky-100/80 px-2 py-0.5 rounded-full border border-sky-200/60">
              Web App 실시간 연결됨
            </span>
          </div>
          <p className="text-[11px] text-sky-800 font-medium leading-relaxed">
            일반 대중이나 고객이 별도 구글 로그인 없이 스마트폰 및 PC에서 바로 접속해 폼을 제출할 수 있는 고유 배포 주소입니다. 제출된 데이터는 스프레드시트에 실시간 적재됩니다.
          </p>
          <div className="flex items-center gap-2 pt-1">
            <input
              type="text"
              readOnly
              value={generatedResult.project.webappUrl}
              className="flex-1 px-2.5 py-1.5 bg-white border border-sky-200 rounded-xl text-xs font-mono text-slate-800 select-all focus:outline-none"
            />
            <button
              type="button"
              onClick={() => {
                navigator.clipboard.writeText(generatedResult.project.webappUrl);
                setCopiedWebappUrl(true);
                setTimeout(() => setCopiedWebappUrl(false), 2000);
              }}
              className="px-3 py-1.5 bg-sky-600 hover:bg-sky-700 text-white rounded-xl text-xs font-bold transition-all flex items-center gap-1 cursor-pointer shrink-0 shadow-sm"
            >
              <Copy className="w-3.5 h-3.5" />
              <span>{copiedWebappUrl ? "복사됨!" : "URL 복사"}</span>
            </button>
            <a
              href={generatedResult.project.webappUrl}
              target="_blank"
              rel="noreferrer"
              className="px-3 py-1.5 bg-white border border-sky-300 hover:bg-sky-100 text-sky-700 rounded-xl text-xs font-bold transition-all flex items-center gap-1 cursor-pointer shrink-0"
            >
              <ExternalLink className="w-3.5 h-3.5" />
              <span>새 탭 열기</span>
            </a>
          </div>
        </div>
      )}

      {/* ⭐ AI 생성 결과 만족도 평가 카드 (AI 자가 학습 연동) */}
      <div className="p-3.5 bg-amber-50/70 border border-amber-200 rounded-2xl space-y-2">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-1.5">
            <Star className="w-4 h-4 text-amber-500 fill-amber-500" />
            <span className="font-extrabold text-slate-800 text-xs">
              AI 생성 결과 만족도 평가 (자가 학습 반영)
            </span>
          </div>
          <span className="text-[10px] font-bold text-amber-700 bg-amber-100/70 px-2 py-0.5 rounded-full border border-amber-200/60">
            Self-improving AI
          </span>
        </div>

        {inlineFeedbackSent ? (
          <div className="p-2.5 bg-white rounded-xl border border-emerald-200 text-center text-xs font-bold text-emerald-700 flex items-center justify-center gap-1.5 shadow-sm">
            <CheckCircle2 className="w-4 h-4 text-emerald-600" />
            <span>소중한 평가가 AI 자가 학습 시스템에 성공적으로 반영되었습니다!</span>
          </div>
        ) : (
          <div className="space-y-2">
            <div className="flex items-center justify-between bg-white p-2 rounded-xl border border-amber-100">
              <span className="text-[11px] font-bold text-slate-600">
                완성된 코드와 기능에 만족하시나요?
              </span>
              <div className="flex items-center gap-1">
                {[1, 2, 3, 4, 5].map((star) => (
                  <button
                    key={star}
                    type="button"
                    onClick={() => setInlineRating(star)}
                    className="p-0.5 hover:scale-110 transition-transform cursor-pointer"
                  >
                    <Star
                      className={`w-4 h-4 ${
                        inlineRating >= star
                          ? "text-amber-400 fill-amber-400 drop-shadow-sm"
                          : "text-slate-200"
                      }`}
                    />
                  </button>
                ))}
                <span className="text-xs font-black text-amber-700 ml-1.5">{inlineRating}점</span>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <input
                type="text"
                value={inlineComment}
                onChange={(e) => setInlineComment(e.target.value)}
                placeholder={
                  inlineRating >= 4
                    ? "칭찬이나 좋았던 점을 남겨주시면 AI가 모범 사례로 학습합니다."
                    : "아쉬웠던 부분이나 개선사항을 남겨주시면 AI가 보완 지침으로 학습합니다."
                }
                className="flex-1 px-2.5 py-1.5 bg-white border border-amber-200 rounded-xl text-xs text-slate-800 focus:outline-none focus:ring-1 focus:ring-amber-500"
              />
              <button
                type="button"
                disabled={inlineSubmitting}
                onClick={async () => {
                  const targetProjId = generatedResult?.project?.id || "temp_proj";
                  setInlineSubmitting(true);
                  try {
                    await apiFetch("/api/feedback", {
                      method: "POST",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify({
                        projectId: targetProjId,
                        projectName: projectName || "신규 프로젝트",
                        rating: inlineRating,
                        comment: inlineComment,
                        scriptCodeSnapshot: generatedResult?.scriptCode,
                      }),
                    });
                    setInlineFeedbackSent(true);
                  } catch {
                  } finally {
                    setInlineSubmitting(false);
                  }
                }}
                className="px-3 py-1.5 bg-amber-500 hover:bg-amber-600 text-white rounded-xl text-xs font-bold transition-all shrink-0 cursor-pointer disabled:opacity-50 shadow-sm"
              >
                {inlineSubmitting ? "반영 중..." : "AI 학습 반영"}
              </button>
            </div>
          </div>
        )}
      </div>

      <div className="pt-3 border-t border-slate-100 flex items-center justify-end">
        <button
          onClick={handleComplete}
          className="px-6 py-2.5 rounded-xl text-xs font-extrabold bg-emerald-600 hover:bg-emerald-700 text-white transition-all shadow-md shadow-emerald-500/20 cursor-pointer"
        >
          워크스페이스로 돌아가기
        </button>
      </div>
    </div>
  );
}
