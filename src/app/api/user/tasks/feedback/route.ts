export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { getCurrentUserEmail } from "@/lib/auth";
import { callUserDataTool, queryTable } from "@/lib/egdesk-helpers";
import { setupDatabase } from "@/lib/setup-db";
import { realtimeHub } from "@/lib/realtime-hub";
import { getKoreanTimeString } from "@/lib/date-utils";
import { invalidateIgnoreProfileCache } from "@/lib/task-ai-intelligence";

/**
 * POST /api/user/tasks/feedback
 * 사용자가 특정 할 일 항목을 "할일 아님(NOT_A_TASK)"으로 표시할 때:
 * 1) 해당 할 일을 소프트 삭제 (deleted_by = "user_not_a_task")
 * 2) 개인화 AI 필터 캐시 무효화 -> 이후 동일 발신자/채팅방/유형은 AI 학습 및 자동 차단 반영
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
    const taskId = body?.taskId ? String(body.taskId).trim() : "";
    const title = body?.title ? String(body.title).trim() : "";
    const feedbackType = String(body?.feedbackType || "NOT_A_TASK").toUpperCase();

    if (!taskId && !title) {
      return NextResponse.json(
        { success: false, error: "taskId 또는 title이 필요합니다." },
        { status: 400 }
      );
    }

    if (feedbackType !== "NOT_A_TASK") {
      return NextResponse.json(
        { success: false, error: "지원하지 않는 feedbackType입니다." },
        { status: 400 }
      );
    }

    const nowStr = getKoreanTimeString();
    const targetRes = await queryTable("sheetbot_tasks", {
      filters: taskId
        ? { id: taskId, user_email: cleanEmail }
        : { title, user_email: cleanEmail },
      limit: 5,
    }).catch(() => ({ rows: [] }));

    let updatedCount = 0;
    for (const row of targetRes.rows || []) {
      if (row.deleted_at) continue;
      await callUserDataTool("user_data_update_rows", {
        tableName: "sheetbot_tasks",
        filters: { id: String(row.id), user_email: cleanEmail },
        updates: {
          deleted_at: nowStr,
          deleted_by: "user_not_a_task",
          updated_at: nowStr,
          updated_by: "user_not_a_task",
        },
      }).catch(() => {});
      updatedCount++;
    }

    invalidateIgnoreProfileCache(cleanEmail);
    realtimeHub.notifyTableChanged("sheetbot_tasks");

    return NextResponse.json({
      success: true,
      feedbackType,
      updatedCount,
      message: "할 일 아님으로 학습 및 제외되었습니다.",
    });
  } catch (err: any) {
    console.error("[TaskFeedback API] POST error:", err);
    return NextResponse.json({ success: false, error: err?.message || "피드백 저장 실패" }, { status: 500 });
  }
}
