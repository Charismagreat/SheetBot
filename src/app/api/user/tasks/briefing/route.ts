export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { getCurrentUserEmail } from "@/lib/auth";
import { queryTable, callAiCaller } from "@/lib/egdesk-helpers";
import { setupDatabase } from "@/lib/setup-db";
import { isNoiseTaskTitle } from "@/lib/task-hub-helper";
import {
  scoreAndRankTasksWithProfile,
  unwrapAiJsonObject,
  type ContactProfileBrief,
} from "@/lib/task-ai-intelligence";

/**
 * GET /api/user/tasks/briefing
 * 관계 인텔리전스(VIP/경제적 가치/리스크) + 마감 임박도 + 방치 기간을 결합하여
 * 오늘의 핵심 Top 3 할 일, 원탭 실행 액션, 3줄 AI 모닝 브리핑을 반환합니다.
 */
export async function GET(req: NextRequest) {
  try {
    await setupDatabase();
    const userEmail = await getCurrentUserEmail(req).catch(() => null);
    if (!userEmail) {
      return NextResponse.json({ success: false, error: "로그인이 필요합니다." }, { status: 401 });
    }

    const cleanEmail = userEmail.toLowerCase().trim();
    const todayIso = new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);

    const [tasksRes, profilesRes] = await Promise.all([
      queryTable("sheetbot_tasks", {
        filters: { user_email: cleanEmail, status: "PENDING" },
        orderBy: "id",
        orderDirection: "DESC",
        limit: 200,
      }).catch(() => ({ rows: [] })),
      queryTable("sheetbot_contact_profiles", {
        filters: { user_email: cleanEmail },
        limit: 200,
      }).catch(() => ({ rows: [] })),
    ]);

    const activePending = (tasksRes.rows || []).filter(
      (r: any) => !r.deleted_at && !isNoiseTaskTitle(String(r.title || ""))
    );
    const activeProfiles: ContactProfileBrief[] = (profilesRes.rows || []).filter(
      (p: any) => !p.deleted_at
    );

    const { top3, staleCount } = scoreAndRankTasksWithProfile(
      activePending,
      activeProfiles,
      todayIso
    );

    // 기본 결정론적 요약 (AI 타임아웃/실패 시 안전 폴백)
    let briefingText =
      activePending.length === 0
        ? "오늘 처리할 미완료 할 일이 없습니다. 여유로운 하루 보내세요!"
        : `오늘 미완료 할 일 ${activePending.length}건 중 핵심 Top ${top3.length}건을 선정했습니다.${
            staleCount > 0 ? ` (3일 이상 장기 미처리 ${staleCount}건 포함)` : ""
          }\n` +
          top3.map((t, i) => `${i + 1}. ${t.title} [${t.reasons.join(" · ")}]`).join("\n");

    let aiGenerated = false;

    if (top3.length > 0) {
      const prompt = [
        `오늘 날짜: ${todayIso}`,
        `총 미완료 할 일: ${activePending.length}건 (3일 이상 장기 미처리: ${staleCount}건)`,
        `AI 선정 핵심 Top 3: ${JSON.stringify(
          top3.map((t) => ({
            title: t.title,
            customer: t.contact_name,
            dueDate: t.due_date,
            reasons: t.reasons,
          }))
        )}`,
        `바쁜 대표/실무자를 위해 위 내용을 바탕으로 오늘 아침 3~4줄 분량의 간결하고 실행 중심적인 한국어 모닝 브리핑을 작성하세요.`,
        `JSON만 응답: {"briefing":"3~4줄 브리핑 텍스트"}`,
      ].join("\n");

      try {
        const aiRes = await Promise.race([
          callAiCaller(prompt, {
            caller: "sheetbot-task-morning-briefing",
            temperature: 0.3,
            maxOutputTokens: 280,
          }),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 5000)),
        ]);

        if (aiRes && (aiRes.text || aiRes.content)) {
          const parsed = unwrapAiJsonObject(aiRes.text || aiRes.content || "");
          const aiText = String(parsed?.briefing || "").trim();
          if (aiText.length >= 15) {
            briefingText = aiText;
            aiGenerated = true;
          }
        }
      } catch (aiErr: any) {
        console.warn("[TaskBriefing API] AI briefing fallback used:", aiErr?.message);
      }
    }

    return NextResponse.json({
      success: true,
      date: todayIso,
      pendingCount: activePending.length,
      staleCount,
      aiGenerated,
      briefingText,
      top3,
    });
  } catch (err: any) {
    console.error("[TaskBriefing API] GET error:", err);
    return NextResponse.json({ success: false, error: err?.message || "브리핑 생성 실패" }, { status: 500 });
  }
}
