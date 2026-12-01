export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { getCurrentUserEmail } from "@/lib/auth";
import { queryTable, callUserDataTool, callAiCaller } from "@/lib/egdesk-helpers";
import { setupDatabase } from "@/lib/setup-db";
import { realtimeHub } from "@/lib/realtime-hub";
import { getKoreanTimeString } from "@/lib/date-utils";
import { isNoiseTaskTitle } from "@/lib/task-hub-helper";

interface CleanupCandidate {
  id: number;
  title: string;
  source_type: string;
  reason: string;
  method: "RULE" | "AI";
}

/**
 * POST /api/user/tasks/cleanup
 * 기존 sheetbot_tasks에 누적된 비할일(노이즈·공지·스팸·잡담) 항목을 규칙 + AI로 정밀 판별하여
 * 안전하게 소프트 삭제(deleted_at) 정리합니다.
 * - body.dryRun === true: 실제 삭제 없이 정리 대상 미리보기만 반환
 * - body.useAi !== false: 규칙 통과 항목 중 최대 40건을 AI 일괄 판별(1회 호출로 토큰 절감)
 */
export async function POST(req: NextRequest) {
  try {
    await setupDatabase();
    const userEmail = await getCurrentUserEmail(req).catch(() => null);
    if (!userEmail) {
      return NextResponse.json({ success: false, error: "로그인이 필요합니다." }, { status: 401 });
    }

    const cleanEmail = userEmail.toLowerCase().trim();
    const body = await req.json().catch(() => ({}));
    const dryRun = Boolean(body?.dryRun);
    const useAi = body?.useAi !== false;

    const res = await queryTable("sheetbot_tasks", {
      filters: { user_email: cleanEmail, status: "PENDING" },
      limit: 300,
      orderBy: "id",
      orderDirection: "DESC",
    }).catch(() => ({ rows: [] }));

    const pendingRows = (res.rows || []).filter((r: any) => !r.deleted_at);
    const toRemove: CleanupCandidate[] = [];
    const remainingForAi: any[] = [];

    // 1단계: 결정론적 노이즈 규칙 판별
    for (const row of pendingRows) {
      const title = String(row.title || "").trim();
      if (!title || isNoiseTaskTitle(title)) {
        toRemove.push({
          id: Number(row.id),
          title,
          source_type: String(row.source_type || ""),
          reason: "규칙 기반 비할일/스팸/시스템 알림",
          method: "RULE",
        });
      } else {
        remainingForAi.push(row);
      }
    }

    // 2단계: AI 일괄 재검증 (최대 40건씩 묶어 1회 호출로 토큰 최소화)
    if (useAi && remainingForAi.length > 0) {
      const batch = remainingForAi.slice(0, 40);
      const compactList = batch.map((r: any) => ({
        id: Number(r.id),
        source: String(r.source_type || ""),
        title: String(r.title || "").slice(0, 120),
      }));

      const prompt = [
        `다음은 사용자의 할 일 목록에 자동 등록된 항목들입니다.`,
        `각 항목을 검토하여 '실제로 본인이 처리해야 할 업무 할 일'이 아닌 노이즈(단체방 일반 공지/교육·세미나 안내/뉴스 스크랩/시스템 알림톡/사적 잡담·농담/스팸 전화 차단 권고)에 해당하는 항목의 id만 선별하세요.`,
        `조금이라도 실질적인 업무 요청·콜백·견적·발주·정산·일정 확정에 해당하면 절대 제거 목록에 넣지 마세요.`,
        `목록: ${JSON.stringify(compactList)}`,
        `반드시 아래 JSON 형식으로만 응답하세요:`,
        `{"remove":[{"id":123,"reason":"제거 사유 20자 이내"}]}`,
      ].join("\n");

      try {
        const aiRes = await Promise.race([
          callAiCaller(prompt, {
            caller: "sheetbot-task-noise-cleanup",
            temperature: 0.1,
            maxOutputTokens: 700,
          }),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 12000)),
        ]);

        const raw = String(aiRes?.text || aiRes?.content || "").trim();
        let text = raw;
        if (text.startsWith("{")) {
          try {
            const first = JSON.parse(text);
            if (typeof first?.content === "string") text = first.content.trim();
          } catch {}
        }
        const cleaned = text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
        const parsed = JSON.parse(cleaned);
        const batchMap = new Map<number, any>(batch.map((r: any) => [Number(r.id), r]));

        for (const item of Array.isArray(parsed?.remove) ? parsed.remove : []) {
          const idNum = Number(item?.id);
          const matched = batchMap.get(idNum);
          if (matched) {
            toRemove.push({
              id: idNum,
              title: String(matched.title || ""),
              source_type: String(matched.source_type || ""),
              reason: String(item?.reason || "AI 비할일 판정"),
              method: "AI",
            });
          }
        }
      } catch (aiErr: any) {
        console.warn("[TaskCleanup] AI batch review skipped:", aiErr?.message);
      }
    }

    // 3단계: dryRun이 아닐 때만 소프트 삭제 수행
    let deletedCount = 0;
    if (!dryRun && toRemove.length > 0) {
      const nowStr = getKoreanTimeString();
      for (const target of toRemove) {
        await callUserDataTool("user_data_update_rows", {
          tableName: "sheetbot_tasks",
          filters: { id: String(target.id), user_email: cleanEmail },
          updates: {
            deleted_at: nowStr,
            deleted_by: `cleanup:${target.method.toLowerCase()}`,
            updated_at: nowStr,
            updated_by: `cleanup:${target.method.toLowerCase()}`,
          },
        }).catch(() => {});
        deletedCount++;
      }
      realtimeHub.notifyTableChanged("sheetbot_tasks");
    }

    return NextResponse.json({
      success: true,
      dryRun,
      scannedCount: pendingRows.length,
      candidateCount: toRemove.length,
      deletedCount,
      candidates: toRemove,
    });
  } catch (err: any) {
    console.error("[TaskCleanup API] POST error:", err);
    return NextResponse.json({ success: false, error: err?.message || "정리 실패" }, { status: 500 });
  }
}
