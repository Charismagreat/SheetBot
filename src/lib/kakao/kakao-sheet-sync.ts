import { NextRequest } from "next/server";
import { getWorkspaceCallOptionsForEmail } from "@/lib/auth";
import { callSheetsTool } from "@/lib/egdesk-helpers";
import { resolveUserSpreadsheet } from "@/lib/sheet-binding-helper";
import { getKoreanTimeString } from "@/lib/date-utils";
import { resolveUserFtsPhoneNumber } from "@/lib/task-hub-helper";
import { isDuplicateAndRegisterKakaoMessage } from "@/lib/kakao-message-dedupe";
import { FTS_INTERNAL_ENDPOINTS } from "@/lib/commands/fts-copilot-bridge";

/**
 * 시트봇 AI 비서 카드를 통해 발송(PC 카톡 브리지 무포커스 자동발송 / 스마트폰 즉시답장 / 카톡방 이동 발송)한
 * 카카오톡 메시지를 파투(FileToSheet) '시트봇 연동 장부 -> 카카오톡대화대장' 시트에 실시간 기록합니다.
 */
export async function appendOutboundKakaoToFtsSheet(params: {
  userEmail: string;
  phoneNumber?: string;
  roomName: string;
  recipientName: string;
  message: string;
  methodLabel: string;
}): Promise<boolean> {
  try {
    const cleanEmail = (params.userEmail || "").toLowerCase().trim();
    const ftsEmailDigits = cleanEmail.match(/^([0-9]{9,12})@(fts\.local|filetosheet\.cloud)$/)?.[1] || "";
    const resolvedPhone =
      (params.phoneNumber || "").replace(/[^0-9]/g, "") ||
      ftsEmailDigits ||
      (cleanEmail ? await resolveUserFtsPhoneNumber(cleanEmail).catch(() => null) : null) ||
      (cleanEmail === "chachogreat@gmail.com" ? "01072165884" : "");

    if (!resolvedPhone) return false;

    const nowStr = getKoreanTimeString();
    const roomLabel = params.roomName || params.recipientName || "대화방";
    const recipientLabel = params.recipientName || params.roomName || "상대방";

    const registerDedupeOnSuccess = () => {
      // 실제 파투 시트 저장이 성공한 뒤에만 통합 지문 캐시에 등록 (저장 실패 시 PC 브리지 kakao_native가 안전망으로 기록)
      isDuplicateAndRegisterKakaoMessage({
        userKey: resolvedPhone,
        roomName: roomLabel,
        senderName: recipientLabel,
        message: params.message,
      });
      if (cleanEmail) {
        isDuplicateAndRegisterKakaoMessage({
          userKey: cleanEmail,
          roomName: roomLabel,
          senderName: recipientLabel,
          message: params.message,
        });
      }
    };

    const ftsHeaders = [
      "일련번호",
      "수신일시",
      "채팅방/발신자",
      "메시지내용",
      "기기명",
      "동기화일시",
    ];

    const rowDataObj = {
      수신일시: nowStr,
      "채팅방/발신자": `📤 [나 ➔ ${roomLabel}]`,
      메시지내용: params.message,
      기기명: params.methodLabel,
      동기화일시: nowStr,
    };

    for (const baseUrl of FTS_INTERNAL_ENDPOINTS) {
      try {
        let inboxToken = "";
        const ensureCtrl = new AbortController();
        const ensureTimer = setTimeout(() => ensureCtrl.abort(), 7500);
        const ensureRes = await fetch(`${baseUrl}/api/inbox/ensure-sheet`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            phoneNumber: resolvedPhone,
            cardId: "kakao_sync",
            sheetName: "카카오톡대화대장",
            headers: ftsHeaders,
          }),
          signal: ensureCtrl.signal,
        }).catch(() => null);
        clearTimeout(ensureTimer);

        if (ensureRes && ensureRes.ok) {
          const ensureJson = await ensureRes.json().catch(() => ({}));
          if (ensureJson?.token) {
            inboxToken = ensureJson.token;
          }
        }

        if (inboxToken) {
          const rowCtrl = new AbortController();
          const rowTimer = setTimeout(() => rowCtrl.abort(), 7500);
          const rowRes = await fetch(`${baseUrl}/api/inbox/${encodeURIComponent(inboxToken)}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              fileName: `카톡발송_${roomLabel}`,
              memo: `[${params.methodLabel}] ${params.message}`,
              rowData: rowDataObj,
            }),
            signal: rowCtrl.signal,
          });
          clearTimeout(rowTimer);
          if (rowRes.ok) {
            registerDedupeOnSuccess();
            return true;
          }
        } else {
          const copilotCtrl = new AbortController();
          const copilotTimer = setTimeout(() => copilotCtrl.abort(), 7500);
          const res = await fetch(`${baseUrl}/api/inbox/copilot`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              phoneNumber: resolvedPhone,
              operation: "ADD_ROW",
              sheetName: "카카오톡대화대장",
              rowValues: rowDataObj,
            }),
            signal: copilotCtrl.signal,
          });
          clearTimeout(copilotTimer);
          if (res.ok) {
            registerDedupeOnSuccess();
            return true;
          }
        }
      } catch {
        // try next endpoint
      }
    }
  } catch (err: any) {
    console.warn("[AiCopilotLearning] appendOutboundKakaoToFtsSheet error:", err.message);
  }
  return false;
}

/**
 * PC 카카오톡 브리지(kakao_native 로컬 DB 감시)에서 감지한 '열린 대화창 실시간 대화(수신 + 내 PC 직접 발신)'를
 * 3단계 중복 방어(logId + 교차 채널 지문 캐시 + 파투 시트 최근 30행 대조)를 거쳐
 * 파투(FileToSheet) '시트봇 연동 장부 -> 카카오톡대화대장' 및 구글 시트에 실시간 적재합니다.
 */
export async function syncPcLiveKakaoMessageToSheets(params: {
  userEmail: string;
  phoneNumber?: string;
  roomName: string;
  senderName: string;
  message: string;
  mine: boolean;
  sentAtStr?: string;
  logId?: string | number;
  pcName?: string;
  req?: NextRequest;
}): Promise<{ synced: boolean; deduplicated: boolean }> {
  try {
    const cleanEmail = (params.userEmail || "").toLowerCase().trim();
    const ftsEmailDigits = cleanEmail.match(/^([0-9]{9,12})@(fts\.local|filetosheet\.cloud)$/)?.[1] || "";
    const resolvedPhone =
      (params.phoneNumber || "").replace(/[^0-9]/g, "") ||
      ftsEmailDigits ||
      (cleanEmail ? await resolveUserFtsPhoneNumber(cleanEmail).catch(() => null) : null) ||
      (cleanEmail === "chachogreat@gmail.com" ? "01072165884" : "");

    const msgText = (params.message || "").trim();
    if (!msgText) return { synced: false, deduplicated: true };

    const primaryKey = resolvedPhone || cleanEmail;
    if (!primaryKey) return { synced: false, deduplicated: false };

    // 2단계 교차 채널 통합 지문 검사 (스마트폰 알림 또는 AI 비서 발송으로 이미 기록된 메시지이면 즉시 스킵)
    // 주의: userEmail이 "01072165884@fts.local"이고 resolvedPhone이 "01072165884"일 때
    // isDuplicateAndRegisterKakaoMessage 내부에서 @fts.local을 제거하므로 두 키가 동일한 cleanUser("01072165884")가 됩니다.
    // 따라서 두 번 호출하면 자기 자신이 방금 등록한 지문에 걸려 항상 중복(true)으로 판정되므로 반드시 서로 다른 정규화 키일 때만 2차 호출합니다.
    const isDupPrimary = isDuplicateAndRegisterKakaoMessage({
      userKey: primaryKey,
      roomName: params.roomName,
      senderName: params.senderName,
      message: msgText,
      logId: params.logId,
    });
    if (isDupPrimary) {
      return { synced: false, deduplicated: true };
    }
    const strippedEmailKey = cleanEmail.replace(/@(fts\.local|filetosheet\.cloud)$/, "");
    if (strippedEmailKey && strippedEmailKey !== primaryKey) {
      const isDupEmail = isDuplicateAndRegisterKakaoMessage({
        userKey: strippedEmailKey,
        roomName: params.roomName,
        senderName: params.senderName,
        message: msgText,
        logId: params.logId,
      });
      if (isDupEmail) {
        return { synced: false, deduplicated: true };
      }
    }

    const nowStr = getKoreanTimeString();
    const sentAt = (params.sentAtStr || "").trim() || nowStr;
    const roomLabel = (params.roomName || params.senderName || "대화방").trim();
    const senderLabel = (params.senderName || roomLabel).trim();
    const pcLabel = (params.pcName || "Windows PC").trim();

    const roomOrSenderCol = params.mine
      ? `📤 [나 ➔ ${roomLabel}]`
      : senderLabel && senderLabel !== roomLabel
        ? `[${roomLabel}] ${senderLabel}`
        : roomLabel;

    const deviceCol = params.mine
      ? `🖥️ 내 PC(${pcLabel}) 카톡 직접발신`
      : `🖥️ 내 PC(${pcLabel}) 카톡 열린창 수신`;

    let ftsSuccess = false;

    // 1. 파투(FileToSheet) '시트봇 연동 장부 -> 카카오톡대화대장' 적재
    const logIdStr = params.logId !== undefined && params.logId !== null ? String(params.logId).trim() : "";
    if (resolvedPhone) {
      const ftsHeaders = [
        "일련번호",
        "수신일시",
        "채팅방/발신자",
        "메시지내용",
        "기기명",
        "동기화일시",
        "상태",
        "메시지ID",
        "파일링크",
      ];
      const rowDataObj = {
        수신일시: sentAt,
        "채팅방/발신자": roomOrSenderCol,
        메시지내용: msgText,
        기기명: deviceCol,
        동기화일시: nowStr,
        상태: "정상",
        메시지ID: logIdStr,
        파일링크: "",
      };

      for (const baseUrl of FTS_INTERNAL_ENDPOINTS) {
        try {
          let inboxToken = "";
          const ensureCtrl = new AbortController();
          const ensureTimer = setTimeout(() => ensureCtrl.abort(), 4500);
          const ensureRes = await fetch(`${baseUrl}/api/inbox/ensure-sheet`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              phoneNumber: resolvedPhone,
              cardId: "kakao_sync",
              sheetName: "카카오톡대화대장",
              headers: ftsHeaders,
            }),
            signal: ensureCtrl.signal,
          }).catch(() => null);
          clearTimeout(ensureTimer);

          if (ensureRes && ensureRes.ok) {
            const ensureJson = await ensureRes.json().catch(() => ({}));
            if (ensureJson?.token) inboxToken = ensureJson.token;
          }

          if (inboxToken) {
            const rowCtrl = new AbortController();
            const rowTimer = setTimeout(() => rowCtrl.abort(), 4500);
            const rowRes = await fetch(`${baseUrl}/api/inbox/${encodeURIComponent(inboxToken)}`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                fileName: `PC카톡_${roomLabel}`,
                memo: `[${deviceCol}] ${msgText}`,
                rowData: rowDataObj,
              }),
              signal: rowCtrl.signal,
            });
            clearTimeout(rowTimer);
            if (rowRes.ok) {
              ftsSuccess = true;
              break;
            }
          }
        } catch {
          // try next endpoint
        }
      }
    }

    // 2. 구글 시트 '[SheetBot] 카카오톡 메시지 대장' 적재 (구글 계정 연동 회원인 경우)
    let googleSheetSuccess = false;
    if (cleanEmail && cleanEmail.includes("@") && !cleanEmail.endsWith("@fts.local") && !cleanEmail.endsWith("@filetosheet.cloud")) {
      try {
        const callOptions = await getWorkspaceCallOptionsForEmail(cleanEmail, params.req);
        const resolved = await resolveUserSpreadsheet({
          userEmail: cleanEmail,
          sheetType: "KAKAO",
          defaultTitle: "[SheetBot] 카카오톡 메시지 대장",
          preferOAuth: true,
          callOptions,
        });
        if (resolved?.spreadsheetId) {
          await ensureKakaoSheetStatusHeaders(resolved.spreadsheetId, callOptions);
          const dirCol = params.mine ? "📤 PC카톡 발신" : "💬 PC카톡 수신";
          const senderCol = params.mine ? `나 ➔ ${roomLabel}` : senderLabel;
          const logIdStr = params.logId !== undefined && params.logId !== null ? String(params.logId).trim() : "";
          await callSheetsTool(
            "sheets_append_values",
            {
              spreadsheetId: resolved.spreadsheetId,
              range: "A:I",
              values: [[sentAt, dirCol, roomLabel, senderCol, msgText, deviceCol, "정상", logIdStr, ""]],
              preferOAuth: true,
            },
            callOptions
          ).catch(() => {});
          googleSheetSuccess = true;
        }
      } catch {}
    }

    return { synced: ftsSuccess || googleSheetSuccess, deduplicated: false };
  } catch (err: any) {
    console.warn("[AiCopilotLearning] syncPcLiveKakaoMessageToSheets error:", err.message);
    return { synced: false, deduplicated: false };
  }
}

/**
 * 구글 시트 '[SheetBot] 카카오톡 메시지 대장'의 1행 헤더(A1:I1)를 보장합니다.
 * - 빈 시트: A1:I1 전체 헤더 생성
 * - 기존 6/8컬럼 시트: G1("상태"), H1("메시지ID"), I1("파일링크")만 안전하게 자동 확장
 */
export async function ensureKakaoSheetStatusHeaders(
  spreadsheetId: string,
  callOptions?: any
): Promise<void> {
  const firstRowCheck = await callSheetsTool(
    "sheets_get_range",
    {
      spreadsheetId,
      range: "A1:I1",
      preferOAuth: true,
    },
    callOptions
  ).catch(() => null);

  const firstRow = firstRowCheck?.values?.[0] || [];
  const hasHeader = Boolean(firstRow[0]);
  const hasStatusHeader = Boolean(firstRow[6]);
  const hasFileLinkHeader = Boolean(firstRow[8]);

  if (!hasHeader) {
    await callSheetsTool(
      "sheets_update_range",
      {
        spreadsheetId,
        range: "A1:I1",
        values: [["수신 일시", "채팅방 구분", "채팅방/상대방 이름", "발신자", "메시지 내용", "기기명", "상태", "메시지ID", "파일링크"]],
        preferOAuth: true,
      },
      callOptions
    ).catch(() => {});
  } else if (!hasStatusHeader || !hasFileLinkHeader) {
    await callSheetsTool(
      "sheets_update_range",
      {
        spreadsheetId,
        range: "G1:I1",
        values: [["상태", "메시지ID", "파일링크"]],
        preferOAuth: true,
      },
      callOptions
    ).catch(() => {});
  }
}

export interface DeletedKakaoMessageEvent {
  logId?: string | number;
  roomName: string;
  senderName?: string;
  message?: string;
  deleteType?: "ALL" | "LOCAL" | string;
  deletedAtStr?: string;
}

/**
 * 파투(FileToSheet) '카카오톡대화대장' 인박스 토큰을 확보하고 PATCH 요청을 전송하는 공용 헬퍼
 */
async function patchFtsKakaoSheet(
  resolvedPhone: string,
  patchBody: Record<string, any>
): Promise<{ ok: boolean; data?: any }> {
  if (!resolvedPhone) return { ok: false };
  const ftsHeaders = [
    "일련번호",
    "수신일시",
    "채팅방/발신자",
    "메시지내용",
    "기기명",
    "동기화일시",
    "상태",
    "메시지ID",
    "파일링크",
  ];
  for (const baseUrl of FTS_INTERNAL_ENDPOINTS) {
    try {
      let inboxToken = "";
      const ensureCtrl = new AbortController();
      const ensureTimer = setTimeout(() => ensureCtrl.abort(), 4500);
      const ensureRes = await fetch(`${baseUrl}/api/inbox/ensure-sheet`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          phoneNumber: resolvedPhone,
          cardId: "kakao_sync",
          sheetName: "카카오톡대화대장",
          headers: ftsHeaders,
        }),
        signal: ensureCtrl.signal,
      }).catch(() => null);
      clearTimeout(ensureTimer);

      if (ensureRes && ensureRes.ok) {
        const ensureJson = await ensureRes.json().catch(() => ({}));
        if (ensureJson?.token) inboxToken = ensureJson.token;
      }

      if (inboxToken) {
        const patchCtrl = new AbortController();
        const patchTimer = setTimeout(() => patchCtrl.abort(), 8000);
        const patchRes = await fetch(`${baseUrl}/api/inbox/${encodeURIComponent(inboxToken)}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(patchBody),
          signal: patchCtrl.signal,
        });
        clearTimeout(patchTimer);
        if (patchRes.ok) {
          const data = await patchRes.json().catch(() => ({}));
          return { ok: true, data };
        }
      }
    } catch {
      // try next endpoint
    }
  }
  return { ok: false };
}

/**
 * PC 카톡 브리지에서 감지한 삭제 메시지/첨부파일을 시트에서 삭제하지 않고
 * 원본 내용은 그대로 보존한 채 구글 시트(G열) 및 파투 시트('상태' 열)에 '🗑️ 삭제됨 (...)' 표시를 기록합니다.
 */
export async function markKakaoMessagesDeletedInSheets(params: {
  userEmail: string;
  phoneNumber?: string;
  deletedMessages: DeletedKakaoMessageEvent[];
  pcName?: string;
  req?: NextRequest;
}): Promise<{ updatedCount: number; alreadyMarkedCount: number; notFoundCount: number; ftsUpdatedCount?: number }> {
  let updatedCount = 0;
  let alreadyMarkedCount = 0;
  let notFoundCount = 0;
  let ftsUpdatedCount = 0;

  try {
    const cleanEmail = (params.userEmail || "").toLowerCase().trim();
    const items = Array.isArray(params.deletedMessages) ? params.deletedMessages : [];
    if (!items.length) {
      return { updatedCount, alreadyMarkedCount, notFoundCount, ftsUpdatedCount };
    }

    // 1. 파투(FileToSheet) '카카오톡대화대장' 삭제 상태 반영
    const ftsEmailDigits = cleanEmail.match(/^([0-9]{9,12})@(fts\.local|filetosheet\.cloud)$/)?.[1] || "";
    const resolvedPhone =
      (params.phoneNumber || "").replace(/[^0-9]/g, "") ||
      ftsEmailDigits ||
      (cleanEmail ? await resolveUserFtsPhoneNumber(cleanEmail).catch(() => null) : null) ||
      (cleanEmail === "chachogreat@gmail.com" ? "01072165884" : "");

    if (resolvedPhone) {
      const ftsRes = await patchFtsKakaoSheet(resolvedPhone, {
        action: "MARK_DELETED",
        deletedMessages: items,
      });
      if (ftsRes.ok && ftsRes.data) {
        ftsUpdatedCount = Number(ftsRes.data.updatedCount || 0);
      }
    }

    // 2. 구글 계정 연동 회원 시트('[SheetBot] 카카오톡 메시지 대장') 반영
    if (!cleanEmail || !cleanEmail.includes("@") || cleanEmail.endsWith("@fts.local") || cleanEmail.endsWith("@filetosheet.cloud")) {
      return {
        updatedCount: ftsUpdatedCount,
        alreadyMarkedCount,
        notFoundCount: Math.max(0, items.length - ftsUpdatedCount),
        ftsUpdatedCount,
      };
    }

    const callOptions = await getWorkspaceCallOptionsForEmail(cleanEmail, params.req);
    const resolved = await resolveUserSpreadsheet({
      userEmail: cleanEmail,
      sheetType: "KAKAO",
      defaultTitle: "[SheetBot] 카카오톡 메시지 대장",
      preferOAuth: true,
      callOptions,
    });

    if (!resolved?.spreadsheetId) {
      return { updatedCount, alreadyMarkedCount, notFoundCount: items.length };
    }

    const spreadsheetId = resolved.spreadsheetId;
    await ensureKakaoSheetStatusHeaders(spreadsheetId, callOptions);

    // 시트 데이터 조회 (A1:H5000 범위)
    const sheetData = await callSheetsTool(
      "sheets_get_range",
      {
        spreadsheetId,
        range: "A1:H5000",
        preferOAuth: true,
      },
      callOptions
    ).catch(() => null);

    const rows: string[][] = Array.isArray(sheetData?.values) ? sheetData.values : [];
    if (rows.length <= 1) {
      return { updatedCount, alreadyMarkedCount, notFoundCount: items.length };
    }

    const nowStr = getKoreanTimeString();
    const matchedRowsInBatch = new Set<number>();

    for (const item of items) {
      const targetLogId = item.logId !== undefined && item.logId !== null ? String(item.logId).trim() : "";
      const targetRoom = (item.roomName || "").trim();
      const targetMsg = (item.message || "").trim();
      const deletedAt = (item.deletedAtStr || "").trim() || nowStr;
      const deleteScopeLabel = item.deleteType === "ALL" ? "모두에게 삭제" : "삭제됨";
      const statusText = `🗑️ ${deleteScopeLabel} (${deletedAt})`;

      let targetRowIndex = -1; // 0-based index in `rows`

      // 1순위: H열(메시지ID / logId) 정확 일치 검색 (최신 행부터 역순 탐색)
      if (targetLogId) {
        for (let i = rows.length - 1; i >= 1; i--) {
          const rowLogId = String(rows[i]?.[7] ?? "").trim();
          if (rowLogId && rowLogId === targetLogId) {
            targetRowIndex = i;
            break;
          }
        }
      }

      // 2순위: 모바일 알림 선행 적재 등으로 H열이 비어있는 경우, C열(채팅방) + E열(메시지 내용) 지문 역순 매칭
      if (targetRowIndex === -1 && targetRoom && targetMsg) {
        for (let i = rows.length - 1; i >= 1; i--) {
          if (matchedRowsInBatch.has(i)) continue;
          const rowRoom = String(rows[i]?.[2] ?? "").trim();
          const rowMsg = String(rows[i]?.[4] ?? "").trim();
          const rowStatus = String(rows[i]?.[6] ?? "").trim();
          const rowLogId = String(rows[i]?.[7] ?? "").trim();
          if (rowRoom === targetRoom && rowMsg === targetMsg && !rowLogId && !rowStatus.includes("삭제")) {
            targetRowIndex = i;
            break;
          }
        }
      }

      if (targetRowIndex === -1) {
        notFoundCount++;
        continue;
      }

      const existingStatus = String(rows[targetRowIndex]?.[6] ?? "").trim();
      if (existingStatus.includes("삭제")) {
        alreadyMarkedCount++;
        continue;
      }

      const sheetRowNumber = targetRowIndex + 1; // 1-based Google Sheet row number
      const existingLogId = String(rows[targetRowIndex]?.[7] ?? "").trim();
      const finalLogId = existingLogId || targetLogId;

      await callSheetsTool(
        "sheets_update_range",
        {
          spreadsheetId,
          range: `G${sheetRowNumber}:H${sheetRowNumber}`,
          values: [[statusText, finalLogId]],
          preferOAuth: true,
        },
        callOptions
      );

      // 메모리 스냅샷 갱신 (동일 배치 내 중복 매칭 방지)
      while (rows[targetRowIndex].length < 8) {
        rows[targetRowIndex].push("");
      }
      rows[targetRowIndex][6] = statusText;
      rows[targetRowIndex][7] = finalLogId;
      matchedRowsInBatch.add(targetRowIndex);
      updatedCount++;
    }

    return {
      updatedCount: Math.max(updatedCount, ftsUpdatedCount),
      alreadyMarkedCount,
      notFoundCount,
      ftsUpdatedCount,
    };
  } catch (err: any) {
    console.warn("[AiCopilotLearning] markKakaoMessagesDeletedInSheets error:", err?.message || err);
    return { updatedCount, alreadyMarkedCount, notFoundCount, ftsUpdatedCount };
  }
}

function parseKstTimeMsSafe(raw?: string | null): number | null {
  if (!raw) return null;
  const s = String(raw).trim();
  const m = s.match(/(\d{4})[-./](\d{1,2})[-./](\d{1,2})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (!m) return null;
  const iso = `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}T${m[4].padStart(2, "0")}:${m[5]}:${m[6] || "00"}+09:00`;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : t;
}

function isKakaoMediaPlaceholderText(text: string): boolean {
  const t = (text || "").trim();
  if (!t) return false;
  return (
    t === "사진" ||
    t === "동영상" ||
    t === "파일" ||
    t.startsWith("[사진") ||
    t.startsWith("[파일") ||
    t.startsWith("[동영상") ||
    t.startsWith("[음성") ||
    t.includes("사진을 보냈습니다") ||
    t.includes("동영상을 보냈습니다") ||
    t.includes("파일을 보냈습니다") ||
    t.includes("음성메시지를 보냈습니다")
  );
}

/**
 * 구글 드라이브에 업로드된 카카오톡 첨부 파일의 링크(webViewLink) 및 원본 파일을
 * 구글 시트 '[SheetBot] 카카오톡 메시지 대장'(E열 요약 + H열 메시지ID + I열 파일링크)과
 * 파투 '카카오톡대화대장'에 동시 연결합니다.
 */
export async function attachDriveLinkToKakaoSheetRow(params: {
  userEmail: string;
  phoneNumber?: string;
  logId?: string | number;
  roomName: string;
  senderName?: string;
  fileName: string;
  mimeType?: string;
  fileBase64?: string;
  webViewLink: string;
  pcName?: string;
  sentAtStr?: string;
  messageContent?: string;
  mediaIndex?: number;
  skipFtsSync?: boolean;
  req?: NextRequest;
}): Promise<{
  updated: boolean;
  appended: boolean;
  spreadsheetId?: string;
  spreadsheetUrl: string;
  rowNumber?: number;
  ftsUpdated?: boolean;
  ftsFileUrl?: string;
}> {
  let ftsUpdated = false;
  let ftsFileUrl = "";
  try {
    const cleanEmail = (params.userEmail || "").toLowerCase().trim();

    // 1. 파투(FileToSheet) '카카오톡대화대장' 원본 파일 저장 + '파일링크' 연결 (브리지 직접 연동 시 skipFtsSync 가능)
    if (!params.skipFtsSync) {
      const ftsEmailDigits = cleanEmail.match(/^([0-9]{9,12})@(fts\.local|filetosheet\.cloud)$/)?.[1] || "";
      const resolvedPhone =
        (params.phoneNumber || "").replace(/[^0-9]/g, "") ||
        ftsEmailDigits ||
        (cleanEmail ? await resolveUserFtsPhoneNumber(cleanEmail).catch(() => null) : null) ||
        (cleanEmail === "chachogreat@gmail.com" ? "01072165884" : "");

      if (resolvedPhone) {
        const ftsRes = await patchFtsKakaoSheet(resolvedPhone, {
          action: "ATTACH_FILE",
          logId: params.logId,
          roomName: params.roomName,
          senderName: params.senderName,
          fileName: params.fileName,
          mimeType: params.mimeType,
          fileBase64: params.fileBase64,
          webViewLink: params.webViewLink,
          pcName: params.pcName,
        });
        if (ftsRes.ok && ftsRes.data) {
          ftsUpdated = Boolean(ftsRes.data.updated || ftsRes.data.appended);
          ftsFileUrl = String(ftsRes.data.fileUrl || "");
        }
      }
    }

    // 2. 구글 시트 '[SheetBot] 카카오톡 메시지 대장' E/H/I열 연결
    if (!cleanEmail || !cleanEmail.includes("@") || cleanEmail.endsWith("@fts.local") || cleanEmail.endsWith("@filetosheet.cloud")) {
      return { updated: ftsUpdated, appended: false, spreadsheetUrl: "", ftsUpdated, ftsFileUrl };
    }
    if (!params.webViewLink) {
      return { updated: ftsUpdated, appended: false, spreadsheetUrl: "", ftsUpdated, ftsFileUrl };
    }

    const callOptions = await getWorkspaceCallOptionsForEmail(cleanEmail, params.req);
    const resolved = await resolveUserSpreadsheet({
      userEmail: cleanEmail,
      sheetType: "KAKAO",
      defaultTitle: "[SheetBot] 카카오톡 메시지 대장",
      preferOAuth: true,
      callOptions,
    });

    if (!resolved?.spreadsheetId) {
      return { updated: false, appended: false, spreadsheetUrl: "", ftsUpdated, ftsFileUrl };
    }

    const spreadsheetId = resolved.spreadsheetId;
    await ensureKakaoSheetStatusHeaders(spreadsheetId, callOptions);

    const sheetData = await callSheetsTool(
      "sheets_get_range",
      {
        spreadsheetId,
        range: "A1:I5000",
        preferOAuth: true,
      },
      callOptions
    ).catch(() => null);

    const rows: string[][] = Array.isArray(sheetData?.values) ? sheetData.values : [];
    const targetLogId = params.logId !== undefined && params.logId !== null ? String(params.logId).trim() : "";
    const targetRoom = (params.roomName || "").trim();
    const targetSender = (params.senderName || "").trim();
    const targetFileName = (params.fileName || "").trim();
    const mediaIndex = Math.max(1, Number(params.mediaIndex || 1) || 1);

    let targetRowIndex = -1;

    // 1순위: H열(메시지ID) 정확 일치
    if (targetLogId) {
      for (let i = rows.length - 1; i >= 1; i--) {
        const rowLogId = String(rows[i]?.[7] ?? "").trim();
        if (rowLogId && rowLogId === targetLogId) {
          targetRowIndex = i;
          break;
        }
      }
    }

    // 2순위: C열(채팅방) + E열(메시지 내용에 파일명 포함) 역순 매칭
    if (targetRowIndex === -1 && targetRoom && targetFileName) {
      for (let i = rows.length - 1; i >= 1; i--) {
        const rowRoom = String(rows[i]?.[2] ?? "").trim();
        const rowMsg = String(rows[i]?.[4] ?? "").trim();
        if (rowRoom === targetRoom && rowMsg.includes(targetFileName)) {
          targetRowIndex = i;
          break;
        }
      }
    }

    // 3순위: 모바일 알림 선기록 행(사진/파일 플레이스홀더) ±2분 매칭으로 2행 중복 원천 방지
    if (targetRowIndex === -1 && mediaIndex === 1) {
      const targetTsMs = parseKstTimeMsSafe(params.sentAtStr);
      const normRoom = targetRoom.replace(/\s+/g, "").toLowerCase();
      const normSender = targetSender.replace(/\s+/g, "").toLowerCase();
      const searchStart = Math.max(1, rows.length - 200);

      for (let i = rows.length - 1; i >= searchStart; i--) {
        const existingLink = String(rows[i]?.[8] ?? "").trim();
        if (existingLink) continue;

        const rowMsg = String(rows[i]?.[4] ?? "").trim();
        if (!isKakaoMediaPlaceholderText(rowMsg)) continue;

        const rowRoom = String(rows[i]?.[2] ?? "").replace(/\s+/g, "").toLowerCase();
        const rowSender = String(rows[i]?.[3] ?? "").replace(/\s+/g, "").toLowerCase();
        const roomMatched =
          (normRoom && (rowRoom.includes(normRoom) || normRoom.includes(rowRoom))) ||
          (normSender && (rowRoom.includes(normSender) || rowSender.includes(normSender)));
        if (!roomMatched) continue;

        const rowTsMs = parseKstTimeMsSafe(rows[i]?.[0]);
        if (targetTsMs !== null && rowTsMs !== null && Math.abs(targetTsMs - rowTsMs) > 120_000) {
          continue;
        }

        targetRowIndex = i;
        break;
      }
    }

    const desiredMessage = (params.messageContent || "").trim() || `[파일: ${targetFileName}]`;

    if (targetRowIndex !== -1) {
      const sheetRowNumber = targetRowIndex + 1;
      const existingMsg = String(rows[targetRowIndex]?.[4] ?? "").trim();
      const existingLink = String(rows[targetRowIndex]?.[8] ?? "").trim();
      const existingLogId = String(rows[targetRowIndex]?.[7] ?? "").trim();
      const finalLogId = existingLogId || targetLogId;

      // 사진 묶음 등으로 여러 파일이 같은 logId에 매칭되면 줄바꿈으로 누적 (중복 링크 방지)
      let finalLink = params.webViewLink;
      if (existingLink && !existingLink.includes(params.webViewLink)) {
        finalLink = `${existingLink}\n${params.webViewLink}`;
      } else if (existingLink.includes(params.webViewLink)) {
        finalLink = existingLink;
      }

      // E열 메시지 내용이 플레이스홀더이거나 파일 태그뿐이면 요약/파일명 포맷으로 업그레이드
      if (params.messageContent && (!existingMsg || isKakaoMediaPlaceholderText(existingMsg))) {
        await callSheetsTool(
          "sheets_update_range",
          {
            spreadsheetId,
            range: `E${sheetRowNumber}`,
            values: [[desiredMessage]],
            preferOAuth: true,
          },
          callOptions
        ).catch(() => {});
      }

      await callSheetsTool(
        "sheets_update_range",
        {
          spreadsheetId,
          range: `H${sheetRowNumber}:I${sheetRowNumber}`,
          values: [[finalLogId, finalLink]],
          preferOAuth: true,
        },
        callOptions
      );

      return {
        updated: true,
        appended: false,
        spreadsheetId,
        spreadsheetUrl: resolved.spreadsheetUrl,
        rowNumber: sheetRowNumber,
        ftsUpdated,
        ftsFileUrl,
      };
    }

    // 매칭되는 기존 행이 없는 경우 신규 행으로 안전하게 기록
    const nowStr = (params.sentAtStr || "").trim() || getKoreanTimeString();
    const roomLabel = targetRoom || "대화방";
    const senderLabel = (params.senderName || roomLabel).trim();
    const deviceLabel = `🖥️ 내 PC(${(params.pcName || "Windows PC").trim()}) 카톡 첨부파일`;

    await callSheetsTool(
      "sheets_append_values",
      {
        spreadsheetId,
        range: "A:I",
        values: [[nowStr, "📎 PC카톡 첨부", roomLabel, senderLabel, desiredMessage, deviceLabel, "정상", targetLogId, params.webViewLink]],
        preferOAuth: true,
      },
      callOptions
    );

    return {
      updated: false,
      appended: true,
      spreadsheetId,
      spreadsheetUrl: resolved.spreadsheetUrl,
      rowNumber: rows.length + 1,
      ftsUpdated,
      ftsFileUrl,
    };
  } catch (err: any) {
    console.warn("[AiCopilotLearning] attachDriveLinkToKakaoSheetRow error:", err?.message || err);
    return { updated: false, appended: false, spreadsheetUrl: "", ftsUpdated, ftsFileUrl };
  }
}

/**
 * 2단계(비동기 백그라운드) AI 요약 완료 후, 핑거프린트 행 검증(H열 logId / I열 webViewLink)을 거쳐
 * 구글 시트 '[SheetBot] 카카오톡 메시지 대장'의 E열(메시지 내용)만 안전하게 갱신합니다.
 * - 사용자가 해당 행을 이미 삭제한 경우 시트 쓰기를 중단(Abort)하여 다른 행 오염을 원천 차단합니다.
 */
export async function updateKakaoSheetRowMessageSummary(params: {
  userEmail: string;
  spreadsheetId?: string;
  logId?: string | number;
  webViewLink?: string;
  finalMessage: string;
  req?: NextRequest;
}): Promise<boolean> {
  try {
    const cleanEmail = (params.userEmail || "").toLowerCase().trim();
    if (!cleanEmail || !cleanEmail.includes("@") || cleanEmail.endsWith("@fts.local") || cleanEmail.endsWith("@filetosheet.cloud")) {
      return false;
    }
    const callOptions = await getWorkspaceCallOptionsForEmail(cleanEmail, params.req);

    let spreadsheetId = params.spreadsheetId || "";
    if (!spreadsheetId) {
      const resolved = await resolveUserSpreadsheet({
        userEmail: cleanEmail,
        sheetType: "KAKAO",
        defaultTitle: "[SheetBot] 카카오톡 메시지 대장",
        preferOAuth: true,
        callOptions,
      });
      spreadsheetId = resolved?.spreadsheetId || "";
    }
    if (!spreadsheetId) return false;

    const sheetData = await callSheetsTool(
      "sheets_get_range",
      {
        spreadsheetId,
        range: "A1:I5000",
        preferOAuth: true,
      },
      callOptions
    ).catch(() => null);

    const rows: string[][] = Array.isArray(sheetData?.values) ? sheetData.values : [];
    const targetLogId = params.logId !== undefined && params.logId !== null ? String(params.logId).trim() : "";
    const targetLink = (params.webViewLink || "").trim();

    let matchedRowIdx = -1;
    for (let i = rows.length - 1; i >= 1; i--) {
      const rowLogId = String(rows[i]?.[7] ?? "").trim();
      const rowLink = String(rows[i]?.[8] ?? "").trim();
      if (targetLink && rowLink.includes(targetLink)) {
        matchedRowIdx = i;
        break;
      }
      if (targetLogId && rowLogId === targetLogId) {
        matchedRowIdx = i;
        break;
      }
    }

    // 핑거프린트 불일치(사용자 삭제 등) 시 안전 폐기
    if (matchedRowIdx === -1) return false;

    const sheetRowNumber = matchedRowIdx + 1;
    await callSheetsTool(
      "sheets_update_range",
      {
        spreadsheetId,
        range: `E${sheetRowNumber}`,
        values: [[params.finalMessage]],
        preferOAuth: true,
      },
      callOptions
    );
    return true;
  } catch (err: any) {
    console.warn("[AiCopilotLearning] updateKakaoSheetRowMessageSummary warning:", err?.message || err);
    return false;
  }
}
