export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { getCurrentUserEmail, getWorkspaceCallOptionsForEmail } from "@/lib/auth";
import {
  callSheetsTool,
  listDriveFiles,
  insertRows,
} from "@/lib/egdesk-helpers";
import { setupDatabase } from "@/lib/setup-db";
import { realtimeHub } from "@/lib/realtime-hub";
import { maskRecipient, formatZeroRetentionContent } from "@/lib/privacy";
import { resolveUserSpreadsheet } from "@/lib/sheet-binding-helper";
import { getKoreanTimeString } from "@/lib/date-utils";
import { extractAndCreateTasksFromMessage, resolveUserFtsPhoneNumber } from "@/lib/task-hub-helper";
import { isDuplicateAndRegisterKakaoMessage } from "@/lib/kakao-message-dedupe";
import { ingestKakaoRelationshipSignalIfVip } from "@/lib/relationship/kakao-signal-hook";

// 15초 이내 동일 카카오톡 메시지 중복 기록 방어 캐시 (키: userEmail:roomName:senderName:message, 값: timestamp)
const recentKakaoDedupeCache = new Map<string, number>();

/**
 * POST /api/user/messages/kakao
 * 스마트폰 시트봇 에이전트(KakaoNotificationListener)에서 수신된 카카오톡 메시지를 받아
 * 구글 드라이브 [SheetBot] 카카오톡 메시지 대장 시트에 실시간 자동 기록
 */
export async function POST(req: NextRequest) {
  try {
    await setupDatabase();

    const body = await req.json().catch(() => ({}));
    const {
      userEmail: bodyEmail,
      chatRoomName,
      sender,
      isGroupChat = false,
      message,
      timestamp,
      deviceId = "SheetBot Agent",
      sheetTitle: rawSheetTitle = "[SheetBot] 카카오톡 메시지 대장",
      autoRecordSheet = true,
    } = body;

    const sessionEmail = await getCurrentUserEmail(req).catch(() => null);
    const headerEmail = req.headers.get("x-sheetbot-user-email");
    const userEmail = (bodyEmail && bodyEmail.includes("@"))
      ? bodyEmail.toLowerCase().trim()
      : (sessionEmail || (headerEmail && headerEmail.includes("@") ? headerEmail.toLowerCase().trim() : ""));

    if (!userEmail) {
      return NextResponse.json({ success: false, error: "로그인이 필요합니다." }, { status: 401 });
    }
    if (!message) {
      return NextResponse.json({ success: false, error: "메시지 내용이 비어있습니다." }, { status: 400 });
    }

    const cleanEmail = userEmail.toLowerCase().trim();
    const roomTypeLabel = isGroupChat ? "단체 단톡방" : "1:1 채팅";
    const roomName = chatRoomName && chatRoomName.trim().length > 0 ? chatRoomName.trim() : (sender || "미지정 방");
    const senderName = sender && sender.trim().length > 0 ? sender.trim() : roomName;
    const nowStr = timestamp || getKoreanTimeString();

    // 0. 15초 이내 동일 카카오톡 메시지 중복 요청 방어 (Idempotency Guard) + PC 카톡 브리지와의 교차 채널 통합 지문 등록
    const dedupeKey = `${cleanEmail}:${roomName}:${senderName}:${message.trim()}`;
    const now = Date.now();
    const lastSeen = recentKakaoDedupeCache.get(dedupeKey) || 0;
    const isCrossDup = isDuplicateAndRegisterKakaoMessage({
      userKey: cleanEmail,
      roomName,
      senderName,
      message,
    });
    const resolvedFtsPhone =
      (await resolveUserFtsPhoneNumber(cleanEmail).catch(() => null)) ||
      (cleanEmail === "chachogreat@gmail.com" ? "01072165884" : "");
    if (resolvedFtsPhone) {
      isDuplicateAndRegisterKakaoMessage({
        userKey: resolvedFtsPhone,
        roomName,
        senderName,
        message,
      });
    }

    if (now - lastSeen < 15_000 || isCrossDup) {
      return NextResponse.json({
        success: true,
        message: "중복된 카카오톡 메시지가 감지되어 시트 중복 기록을 안전하게 방어했습니다.",
        isDuplicate: true,
      });
    }
    recentKakaoDedupeCache.set(dedupeKey, now);

    // 오래된 캐시 정리 (최대 200개 유지)
    if (recentKakaoDedupeCache.size > 200) {
      const threshold = now - 60_000;
      for (const [k, v] of recentKakaoDedupeCache.entries()) {
        if (v < threshold) recentKakaoDedupeCache.delete(k);
      }
    }

    // [SheetBot] 표준 네이밍 원칙 준수
    let sheetTitle = rawSheetTitle.trim();
    if (!sheetTitle.startsWith("[SheetBot]")) {
      sheetTitle = `[SheetBot] ${sheetTitle}`;
    }

    // 1. 구글 스프레드시트 대장 고유 ID 영구 바인딩 및 행 기록
    let spreadsheetUrl = "";
    if (autoRecordSheet) {
      try {
        const callOptions = await getWorkspaceCallOptionsForEmail(cleanEmail, req);
        const resolved = await resolveUserSpreadsheet({
          userEmail: cleanEmail,
          sheetType: "KAKAO",
          defaultTitle: "[SheetBot] 카카오톡 메시지 대장",
          requestedTitle: sheetTitle,
          preferOAuth: true,
          callOptions,
        });

        const targetSpreadsheetId = resolved.spreadsheetId;
        spreadsheetUrl = resolved.spreadsheetUrl;

        // 시트에 신규 카카오톡 메시지 행 추가 (자가 치유: 1행 헤더 A1:I1 보장 — G: 상태, H: 메시지ID, I: 파일링크)
        if (targetSpreadsheetId) {
          const headerValues = [
            ["수신 일시", "채팅방 구분", "채팅방/상대방 이름", "발신자", "메시지 내용", "기기명", "상태", "메시지ID", "파일링크"]
          ];

          // 1행 A1:I1 확인하여 비어있으면 전체 헤더 주입, 기존 6/8컬럼 시트는 부족한 우측 헤더만 자동 확장
          const firstRowCheck = await callSheetsTool(
            "sheets_get_range",
            {
              spreadsheetId: targetSpreadsheetId,
              range: "A1:I1",
              preferOAuth: true,
            },
            callOptions
          ).catch(() => null);

          const firstRow = firstRowCheck?.values?.[0] || [];
          const hasHeaderOrData = Boolean(firstRow[0]);
          const hasStatusHeader = Boolean(firstRow[6]);
          const hasFileLinkHeader = Boolean(firstRow[8]);

          if (!hasHeaderOrData) {
            await callSheetsTool(
              "sheets_update_range",
              {
                spreadsheetId: targetSpreadsheetId,
                range: "A1:I1",
                values: headerValues,
                preferOAuth: true,
              },
              callOptions
            ).catch(() => {});

            await callSheetsTool(
              "sheets_format_headers",
              {
                spreadsheetId: targetSpreadsheetId,
                tabName: "시트1",
                headerBgColor: "#3c1e1e",
                headerTextColor: "#fee500",
                preferOAuth: true,
              },
              callOptions
            ).catch(() => {});
          } else if (!hasStatusHeader || !hasFileLinkHeader) {
            await callSheetsTool(
              "sheets_update_range",
              {
                spreadsheetId: targetSpreadsheetId,
                range: "G1:I1",
                values: [["상태", "메시지ID", "파일링크"]],
                preferOAuth: true,
              },
              callOptions
            ).catch(() => {});
          }

          const newRowValues = [
            [nowStr, roomTypeLabel, roomName, senderName, message, deviceId, "정상", "", ""]
          ];
          await callSheetsTool(
            "sheets_append_values",
            {
              spreadsheetId: targetSpreadsheetId,
              range: "A:I",
              values: newRowValues,
              preferOAuth: true,
            },
            callOptions
          ).catch((err: any) => console.warn("[KakaoSync] append_values warning:", err.message));
        }
      } catch (sheetErr: any) {
        console.warn("[KakaoSync] Sheet auto-record warning:", sheetErr.message);
      }
    }

    // 2. 발송/수신 감사 대장 DB 적재 (Zero-Retention: 고객 개인정보 마스킹 및 대화 본문 서버 미보관 정책 준수)
    const logId = Date.now();
    await insertRows("sheetbot_user_dispatch_logs", [
      {
        id: logId,
        user_email: cleanEmail,
        rule_id: "INBOUND_KAKAO",
        rule_name: "🟡 카카오톡 메시지 실시간 수신",
        device_id: deviceId,
        recipient: `[${roomTypeLabel}] ${roomName} (${maskRecipient(senderName)})`,
        content: formatZeroRetentionContent("카카오톡 메시지", message.length),
        status: "INBOUND",
        error_message: null,
        created_at: new Date().toISOString(),
      },
    ]).catch((err) => console.warn("[KakaoSync] DB log insert warning:", err.message));

    // 2-1. 수신된 카카오톡 메시지에서 비즈니스 할 일(Action Item) 실시간 자동 추출 및 할 일 허브 등록 (Zero-Block 백그라운드)
    void extractAndCreateTasksFromMessage({
      userEmail: cleanEmail,
      sourceType: "KAKAO",
      message,
      contactName: senderName,
      chatRoomName: roomName,
      timestamp: nowStr,
      deepLink: spreadsheetUrl || undefined,
    }).catch((err) => console.warn("[KakaoSync] Task extraction warning:", err?.message));

    // 2-2. 👑 VIP 전용 관계 코파일럿 비동기 자동 적재 (전화번호 없는 카톡 상대방 포함, Non-blocking)
    void ingestKakaoRelationshipSignalIfVip({
      userEmail: cleanEmail,
      roomName,
      senderName,
      message,
      isGroupChat: Boolean(isGroupChat),
      mine: false,
      occurredAt: nowStr,
      sourceRef: `kakao_mobile:${roomName}`,
    });

    // 3. 실시간 SSE 브로드캐스트
    try {
      realtimeHub.broadcast("sms", {
        type: "DATA_CHANGED",
        source: "agent2_inbound_kakao",
        tableName: "sheetbot_user_dispatch_logs",
        action: "INSERT",
        userEmail: cleanEmail,
        logId,
        timestamp: new Date().toISOString(),
      });
    } catch {}

    return NextResponse.json({
      success: true,
      message: "카카오톡 메시지가 구글 시트에 안전하게 기록되었습니다.",
      spreadsheetUrl,
      logId,
    });
  } catch (err: any) {
    console.error("[KakaoSync] Error:", err);
    return NextResponse.json({ success: false, error: err.message }, { status: 500 });
  }
}
