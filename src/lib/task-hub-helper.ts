import {
  callSheetsTool,
  listDriveFiles,
  queryTable,
  insertRows,
  callUserDataTool,
  callAiCaller,
} from "@/lib/egdesk-helpers";
import { getWorkspaceCallOptionsForEmail, HOST_WORKSPACE_OWNER_EMAIL } from "@/lib/auth";
import { HOST_KNOWN_SHEET_IDS } from "@/lib/sheet-binding-helper";
import { setupDatabase } from "@/lib/setup-db";
import { realtimeHub } from "@/lib/realtime-hub";
import { getKoreanTimeString } from "@/lib/date-utils";
import {
  getUserTaskIgnoreProfile,
  shouldBlockByUserIgnoreProfile,
  buildIgnorePromptHint,
  tryMergeWithExistingPendingTask,
} from "@/lib/task-ai-intelligence";

export interface TaskItemInput {
  userEmail: string;
  userPhone?: string;
  ftsProjectId?: string;
  title?: string;
  taskTitle?: string;
  description?: string;
  sourceType: "CALL_RECORDING" | "MEETING_RECORDING" | "MISSED_CALL" | "ORDER_DELAY" | "ORDER" | "KAKAO" | "SMS" | "EMAIL";
  sourceId?: string;
  sourceRef?: string;
  contactName?: string;
  contactPhone?: string;
  dueDate?: string;
  priority?: string;
  badgeText?: string;
  deepLink?: string;
  skipFtsSync?: boolean;
}

export interface ParsedTaskItem {
  title: string;
  dueDate?: string;
  priority: "URGENT 🔴" | "HIGH 🟡" | "NORMAL ⚪";
}

function normalizePriority(raw?: string): "URGENT 🔴" | "HIGH 🟡" | "NORMAL ⚪" {
  if (!raw) return "NORMAL ⚪";
  const upper = raw.toUpperCase();
  if (upper.includes("URGENT") || upper.includes("긴급")) return "URGENT 🔴";
  if (upper.includes("HIGH") || upper.includes("높음")) return "HIGH 🟡";
  return "NORMAL ⚪";
}

// 사용자별 마스터 할 일 시트 ID 메모리 캐시 (0초 즉각 매핑)
const userTaskSheetCache = new Map<string, string>();

/**
 * 0초 메모리 캐시에서 마스터 할 일 시트 ID 즉시 반환 (미스 시 백그라운드 워밍만 트리거, 응답 블로킹 없음)
 */
export function getCachedUserTaskSpreadsheet(userEmail: string): string | null {
  const cleanEmail = userEmail.toLowerCase().trim();
  const cached = userTaskSheetCache.get(cleanEmail) || null;
  if (!cached) {
    void resolveUserTaskSpreadsheet(cleanEmail).catch(() => {});
  }
  return cached;
}

// 🛡️ 1시간 멱등성 메모리 캐시 (동일 출처 + 동일 제목 중복 등록 원천 차단)
const recentTasksMemoryCache = new Set<string>();

/**
 * 회원별 '[SheetBot] 통합 할 일 대장' 구글 스프레드시트 탐색 또는 자동 프로비저닝
 * 🛡️ 멀티테넌트 완전 격리: 일반 회원은 유효한 방문자 Google OAuth 세션(callOptions)이 없으면 즉시 차단
 */
export async function resolveUserTaskSpreadsheet(userEmail: string): Promise<string | null> {
  const cleanEmail = userEmail.toLowerCase().trim();
  const isHostOwner = cleanEmail === HOST_WORKSPACE_OWNER_EMAIL;

  // 🛡️ [1차 멀티테넌트 격리 가드] 일반 회원이 본인 Google OAuth 세션이 없으면 호스트 드라이브 접근 원천 차단
  const callOptions = await getWorkspaceCallOptionsForEmail(cleanEmail);
  if (!isHostOwner && (!callOptions?.asVisitor || !callOptions?.visitorSessionId?.trim())) {
    return null;
  }

  if (userTaskSheetCache.has(cleanEmail)) {
    const cachedId = userTaskSheetCache.get(cleanEmail)!;
    if (!isHostOwner && HOST_KNOWN_SHEET_IDS.has(cachedId)) {
      userTaskSheetCache.delete(cleanEmail);
    } else {
      return cachedId;
    }
  }

  const sheetTitle = "[SheetBot] 통합 할 일 대장";

  try {
    // 1. 본인 드라이브에서 기존 시트 탐색 (반드시 callOptions 경유)
    const searchRes = (await listDriveFiles(
      {
        query: `name = '${sheetTitle}' and mimeType = 'application/vnd.google-apps.spreadsheet' and trashed = false`,
      },
      { preferOAuth: true, ...callOptions }
    )) as any;

    const files = searchRes?.files || [];
    if (files.length > 0) {
      const sheetId = files[0].id;
      if (!isHostOwner && HOST_KNOWN_SHEET_IDS.has(sheetId)) {
        return null;
      }
      userTaskSheetCache.set(cleanEmail, sheetId);
      return sheetId;
    }

    // 2. 시트가 없으면 본인 드라이브에 신규 생성 (반드시 callOptions 경유)
    const createRes = (await callSheetsTool(
      "sheets_create_spreadsheet",
      {
        title: sheetTitle,
        preferOAuth: true,
      },
      callOptions
    )) as any;

    const newSheetId = createRes?.spreadsheetId;
    if (newSheetId) {
      // 3. 마스터 헤더 초기화 및 열 서식 설정
      const headers = [
        "완료",
        "마감 기한",
        "중요도",
        "할 일 내용",
        "안내/상태 뱃지",
        "관련 고객",
        "출처 구분",
        "원본 바로가기",
        "완료 일시",
      ];

      await callSheetsTool(
        "sheets_update_range",
        {
          spreadsheetId: newSheetId,
          range: "A1:I1",
          values: [headers],
          preferOAuth: true,
        },
        callOptions
      ).catch(() => {});

      // 상단 헤더 서식 스타일링
      await callSheetsTool(
        "sheets_format_headers",
        {
          spreadsheetId: newSheetId,
          tabName: "시트1",
          headers,
          theme: "emerald",
          preferOAuth: true,
        },
        callOptions
      ).catch(() => {});

      userTaskSheetCache.set(cleanEmail, newSheetId);
      return newSheetId;
    }
  } catch (err: any) {
    console.warn(`[TaskHubHelper] Failed to resolve task spreadsheet for ${cleanEmail}:`, err.message);
  }

  return null;
}

const MIN_AI_TASK_CONFIDENCE = 0.75;

/**
 * 할 일로 등록·노출되어서는 안 되는 노이즈/스팸/시스템알림/기계적 더미 판별 (전역 단일 기준)
 * - 제목(rawTitle)뿐만 아니라 본문(description)과 발신자/대표번호까지 통합 검사하여
 *   UTF-8 깨짐으로 일부 글자가 유실된 통신사·기관 안내 문자도 확실히 차단합니다.
 */
export function isNoiseTaskTitle(
  rawTitle: string,
  description?: string | null,
  contactPhone?: string | null,
  contactName?: string | null
): boolean {
  const t = String(rawTitle || "").replace(/\uFFFD+/g, "").trim();
  if (t.length < 4) return true;

  const desc = String(description || "").replace(/\uFFFD+/g, "").trim();
  const combined = desc ? `${t}\n${desc}` : t;

  // 1. 무의미한 더미/빈 후속조치 문구
  if (
    /^(?:\[후속\s*조치\s*\d*\]|\(없음[^)]*\)|\(후속\s*조치\s*없음\)|없음(?:\s|$|-)|해당\s*없음|특이사항\s*없음)$/i.test(
      t
    )
  ) {
    return true;
  }
  if (
    /담당자\s*확인\s*필요|확인\s*완료|특이사항\s*없음|별도\s*후속\s*조치\s*없음|후속\s*조치\s*없음|할\s*일\s*없음|추가\s*조치\s*불필요/i.test(
      t
    )
  ) {
    return true;
  }

  // 2. 통화 녹음 AI가 스팸/단순 통화에서 억지로 만든 기계적 권고
  if (
    /스팸\s*(?:의심\s*)?(?:번호\s*)?(?:수신\s*)?차단|수신\s*거부\s*등록|불필요한\s*(?:마케팅|텔레마케팅|영업|광고성?)\s*전화|텔레마케팅\/영업\s*전화|필요\s*시\s*상대방.*재(?:연락|발신)|관련\s*문의\s*필요\s*시.*재연락\s*여부\s*확인/i.test(
      t
    )
  ) {
    return true;
  }

  // 3. 택배/결제수단 등록/보험 갱신/통신사 수신동의 안내/대량 공지/광고(본문 포함 통합 검사)
  if (
    /딩동♬|집배송\s*안내|롯데택배로\s*수거|결제수단이?\s*(?:등록|변경|해지)되었습니다|모바일\s*갱신안내|역량강화교육\s*안내|무료\s*수신거부|수신거부\s*\(?080|\(광고\)|\[광고\]|연탄맥 설정 환경 문제로 인한 개발 지연 해결 방안/i.test(
      combined
    )
  ) {
    return true;
  }

  // 4. 통신사/기업 법정 수신동의 안내, 카카오 지갑/쿠폰/채용추천/알리바바/GoDaddy/본인발신(📤)/나와의채팅/첨부파일 등 비할일 알림
  if (
    /수신\s*동의\s*(?:상태|내역|날짜|철회)|혜택정보|정보통신망|정보신망|광고성\s*정보|광성\s*정보|답하셔도\s*받을\s*수\s*없습니다|회신하셔도\s*받을\s*수\s*없습니다|고객센터로\s*문의해\s*주세요|카카오톡\s*지갑|인증\s*요청이\s*도착했습니다|원티드\s*WANTED|맞춤\s*포지션이\s*있을\s*경우|쿠폰이\s*도착했어요|쿠폰함에서\s*충전|적립금\s*충전\s*쿠폰|Trade\s*Assurance로\s*보호됩니다|나와의\s*채팅|\[카카오톡\s*첨부파일:|파투\s*모바일\s*업로드|\[GoDaddy\]|📤|Edited\s+\S+\.md/i.test(
      combined
    )
  ) {
    return true;
  }
  if (String(contactName || "").trim() === "나" && /첨부파일|kakao_\d+\.jpe?g|영수증/i.test(combined)) {
    return true;
  }

  // 5. 미등록 연락처 + 기업 대표번호(15xx/16xx/18xx) + [Web발신] 일괄 안내 문자
  const digits = String(contactPhone || "").replace(/[^0-9]/g, "");
  const cName = String(contactName || "").trim();
  const isUnsaved = !cName || cName === "미등록 연락처" || cName === "미저장 번호";
  if (isUnsaved && /^(15|16|18)\d{6}$/.test(digits) && /\[Web발신\]/i.test(combined)) {
    return true;
  }

  // 6. 신문/뉴스 스크랩 패턴
  if (/\(\d{1,2}월\s*\d{1,2}일\s*[가-힣]{2,8}(?:신문|경제|일보)\)/.test(combined)) {
    return true;
  }

  return false;
}

/**
 * 스마트 통합 할 일 허브에 신규 과업 원자적 등록 (DB + 구글 시트 마스터 대장)
 */
export async function createTaskItem(input: TaskItemInput): Promise<{ success: boolean; taskId?: number }> {
  try {
    await setupDatabase();
    const cleanEmail = input.userEmail.toLowerCase().trim();
    const nowStr = getKoreanTimeString();
    const priority = normalizePriority(input.priority);
    const status = "PENDING";
    const taskId = Date.now();
    const finalTitle = (input.taskTitle || input.title || "").trim();
    if (!finalTitle || isNoiseTaskTitle(finalTitle, input.description, input.contactPhone, input.contactName)) {
      console.log(`[TaskHubHelper] 🛡️ Noise task blocked before insert: "${finalTitle}"`);
      return { success: false };
    }
    const finalSourceId = input.sourceRef || input.sourceId || null;
    // 🛡️ 중복 방어 키 생성 (사용자 + 출처식별자 + 할일제목)
    const idempotencyKey = `${cleanEmail}::${finalSourceId || 'none'}::${finalTitle}`;
    if (recentTasksMemoryCache.has(idempotencyKey)) {
      console.log(`[TaskHubHelper] 🛡️ Duplicate task blocked by memory cache: "${finalTitle}" (${finalSourceId})`);
      return { success: true, taskId };
    }

    // DB 기존 등록 여부 사전 검증
    if (finalSourceId) {
      const existingRes = await queryTable("sheetbot_tasks", {
        filters: {
          user_email: cleanEmail,
          source_id: String(finalSourceId),
        },
        limit: 50,
      }).catch(() => ({ rows: [] }));

      const isDuplicate = (existingRes?.rows || []).some(
        (r: any) => !r.deleted_at && String(r.title).trim() === finalTitle
      );

      if (isDuplicate) {
        console.log(`[TaskHubHelper] 🛡️ Task already registered in DB: "${finalTitle}" (${finalSourceId}). Skipping duplicate.`);
        recentTasksMemoryCache.add(idempotencyKey);
        return { success: true, taskId };
      }
    }

    recentTasksMemoryCache.add(idempotencyKey);
    setTimeout(() => recentTasksMemoryCache.delete(idempotencyKey), 3600000);


    // 1. My DB sheetbot_tasks 테이블 적재
    await insertRows("sheetbot_tasks", [
      {
        id: taskId,
        user_email: cleanEmail,
        title: finalTitle,
        description: input.description || null,
        source_type: input.sourceType,
        source_id: finalSourceId,
        contact_name: input.contactName || null,
        contact_phone: input.contactPhone || null,
        due_date: input.dueDate || null,
        priority: priority,
        status: status,
        badge_text: input.badgeText || null,
        deep_link: input.deepLink || null,
        created_at: nowStr,
        updated_at: nowStr,
        updated_by: "system",
      },
    ]);

    // 2. 구글 스프레드시트 마스터 대장에 원자적 행 추가 (비동기 병렬, 반드시 callOptions 경유)
    void (async () => {
      try {
        const isHostOwner = cleanEmail === HOST_WORKSPACE_OWNER_EMAIL;
        const callOptions = await getWorkspaceCallOptionsForEmail(cleanEmail);
        if (!isHostOwner && (!callOptions?.asVisitor || !callOptions?.visitorSessionId?.trim())) {
          return;
        }
        const sheetId = await resolveUserTaskSpreadsheet(cleanEmail);
        if (sheetId && (isHostOwner || !HOST_KNOWN_SHEET_IDS.has(sheetId))) {
          const sourceIcon = whenSourceTypeToIcon(input.sourceType);
          const contactDisplay = input.contactName
            ? (input.contactPhone ? `${input.contactName} (${input.contactPhone})` : input.contactName)
            : (input.contactPhone || "-");

          const linkFormula = input.deepLink
            ? (input.deepLink.startsWith("http") ? `=HYPERLINK("${input.deepLink}", "▶ 바로가기")` : input.deepLink)
            : "-";

          const rowValues = [
            [
              false, // A열: 완료 체크박스
              input.dueDate || "-",
              priority,
              finalTitle,
              input.badgeText || "-",
              contactDisplay,
              sourceIcon,
              linkFormula,
              "-", // I열: 완료 일시
            ],
          ];

          await callSheetsTool(
            "sheets_append_values",
            {
              spreadsheetId: sheetId,
              range: "A:I",
              values: rowValues,
              preferOAuth: true,
            },
            callOptions
          );
        }
      } catch (sheetErr: any) {
        console.warn(`[TaskHubHelper] Sheet append warning:`, sheetErr.message);
      }
    })();

    // 3. 파일투시트(FileToSheet / 파투) '통합할일대장' 시트에 양방향 자동 기록 (비동기 병렬)
    if (!input.skipFtsSync) {
      void syncTaskItemToFileToSheet(
        cleanEmail,
        {
          id: taskId,
          title: finalTitle,
          description: input.description || null,
          sourceType: input.sourceType,
          sourceId: finalSourceId ? String(finalSourceId) : undefined,
          contactName: input.contactName || null,
          contactPhone: input.contactPhone || null,
          dueDate: input.dueDate || null,
          priority,
          status,
          badgeText: input.badgeText || null,
          createdAt: nowStr,
        },
        {
          phoneNumber: input.userPhone,
          projectId: input.ftsProjectId,
        }
      ).catch((ftsErr: any) => {
        console.warn(`[TaskHubHelper] FileToSheet task sync warning:`, ftsErr?.message);
      });
    }

    // 4. SSE DB Watcher 변경 알림 브로드캐스트
    realtimeHub.notifyTableChanged("sheetbot_tasks");

    return { success: true, taskId };
  } catch (err: any) {
    console.error("[TaskHubHelper] createTaskItem failed:", err);
    return { success: false };
  }
}

/**
 * 부재중 전화 사후 자동 해결 (Auto-Resolve Engine)
 * - 통화 녹음이 업로드되거나 발신 통화가 성사되었을 때, 해당 고객 번호의 PENDING 부재중 전화 할 일을 찾아 자동 완료
 */
export async function autoResolveMissedCallTasks(userEmail: string, contactPhone: string): Promise<number> {
  if (!contactPhone || contactPhone.length < 8) return 0;
  try {
    await setupDatabase();
    const cleanEmail = userEmail.toLowerCase().trim();
    const cleanPhone = contactPhone.replace(/[^0-9]/g, "");

    // 1. 해당 고객의 PENDING 부재중 전화 과업 조회
    const queryRes = await queryTable("sheetbot_tasks", {
      filters: {
        user_email: cleanEmail,
        source_type: "MISSED_CALL",
        status: "PENDING",
      },
      limit: 10,
    }).catch(() => ({ rows: [] }));

    const matchedTasks = (queryRes.rows || []).filter((r: any) => {
      const taskPhone = (r.contact_phone || r.contact_name || "").replace(/[^0-9]/g, "");
      return taskPhone.length >= 8 && (taskPhone.includes(cleanPhone) || cleanPhone.includes(taskPhone));
    });

    if (matchedTasks.length === 0) return 0;

    const nowStr = getKoreanTimeString();
    let resolvedCount = 0;

    for (const task of matchedTasks) {
      await callUserDataTool("user_data_update_rows", {
        tableName: "sheetbot_tasks",
        filters: { id: task.id },
        updates: {
          status: "DONE",
          completed_at: nowStr,
          completed_by: "auto-callback",
          updated_at: nowStr,
          badge_text: "재통화 완료(자동해결)",
        },
      }).catch(() => {});
      resolvedCount++;
    }

    if (resolvedCount > 0) {
      realtimeHub.notifyTableChanged("sheetbot_tasks");
      console.log(`[TaskHubHelper] 🎉 Auto-resolved ${resolvedCount} missed call task(s) for ${contactPhone}`);
    }

    return resolvedCount;
  } catch (err: any) {
    console.warn("[TaskHubHelper] autoResolveMissedCallTasks error:", err.message);
    return 0;
  }
}

/**
 * 통화 녹음 AI STT actionItems 원문에서 개별 과업 분리 파싱
 */
export function parseActionItems(actionItemsText: string): ParsedTaskItem[] {
  if (!actionItemsText || actionItemsText.trim().length === 0) return [];
  const lines = actionItemsText.split("\n");
  const result: ParsedTaskItem[] = [];

  for (const line of lines) {
    const cleaned = line.replace(/^[•\-\*\d\.\s]+/, "").trim();
    if (cleaned.length >= 4 && !isNoiseTaskTitle(cleaned)) {
      let priority: "URGENT 🔴" | "HIGH 🟡" | "NORMAL ⚪" = "NORMAL ⚪";
      if (cleaned.includes("긴급") || cleaned.includes("당일") || cleaned.includes("즉시")) {
        priority = "URGENT 🔴";
      } else if (cleaned.includes("내일") || cleaned.includes("확인 요망") || cleaned.includes("콜백")) {
        priority = "HIGH 🟡";
      }

      // 기한 추론
      let dueDate: string | undefined = undefined;
      const today = new Date();
      if (cleaned.includes("오늘") || cleaned.includes("당일")) {
        dueDate = today.toISOString().slice(0, 10);
      } else if (cleaned.includes("내일")) {
        const tomorrow = new Date(today.getTime() + 86400000);
        dueDate = tomorrow.toISOString().slice(0, 10);
      }

      result.push({
        title: cleaned,
        dueDate,
        priority,
      });
    }
  }

  return result;
}

/**
 * 간편 주문 대장 지연 감지기 (Order Delay Threshold Sweeper)
 * - 24시간 미입금: [안내요망] 뱃지와 함께 할 일 등록
 * - 결제 후 48시간 미출고: [출고지연 🔴] 뱃지와 함께 할 일 등록
 */
export async function checkOrderDelayTasks(userEmail: string): Promise<{ unbilledCount: number; delayedCount: number }> {
  const cleanEmail = userEmail.toLowerCase().trim();
  let unbilledCount = 0;
  let delayedCount = 0;

  try {
    await setupDatabase();
    const quotesRes = await queryTable("sheetbot_quotes", {
      filters: { user_email: cleanEmail },
      limit: 100,
      orderBy: "id",
      orderDirection: "DESC",
    }).catch(() => ({ rows: [] }));

    const quotes = quotesRes.rows || [];
    if (quotes.length === 0) return { unbilledCount: 0, delayedCount: 0 };

    // 기존에 등록된 미완료(PENDING) ORDER_DELAY 할 일 조회 (중복 등록 방어)
    const existingTasksRes = await queryTable("sheetbot_tasks", {
      filters: { user_email: cleanEmail, status: "PENDING" },
      limit: 100,
    }).catch(() => ({ rows: [] }));

    const existingSourceIds = new Set(
      (existingTasksRes.rows || []).map((t: any) => `${t.source_id}_${t.badge_text}`)
    );

    const now = Date.now();
    const oneDayMs = 24 * 60 * 60 * 1000;
    const twoDaysMs = 48 * 60 * 60 * 1000;

    for (const q of quotes) {
      if (q.deleted_at) continue;
      const orderId = String(q.id);
      const createdAt = new Date(q.created_at || q.viewed_at || 0).getTime();
      const elapsed = now - createdAt;
      const status = String(q.status || "접수").toUpperCase();
      const customer = q.customer_name || "고객";
      const phone = q.customer_phone || "";

      // 1. 주문 후 24시간 경과 미입금 건
      const isUnpaid = ["ORDERED", "접수", "PENDING"].includes(status);
      if (isUnpaid && elapsed >= oneDayMs) {
        const badgeText = "안내요망";
        const key = `${orderId}_${badgeText}`;
        if (!existingSourceIds.has(key)) {
          await createTaskItem({
            userEmail: cleanEmail,
            sourceType: "ORDER_DELAY",
            sourceId: orderId,
            contactName: `${customer} (${phone})`,
            contactPhone: phone,
            title: `[미입금 안내요망] ${customer}님 주문 입금 확인 및 안내 (24시간 경과)`,
            dueDate: new Date().toISOString().slice(0, 10),
            priority: "HIGH 🟡",
            badgeText,
          });
          existingSourceIds.add(key);
          unbilledCount++;
        }
      }

      // 2. 결제 완료 후 48시간 경과 미출고 건
      const isPaid = ["PAID", "결제완료"].includes(status);
      if (isPaid && elapsed >= twoDaysMs) {
        const badgeText = "출고지연 🔴";
        const key = `${orderId}_${badgeText}`;
        if (!existingSourceIds.has(key)) {
          await createTaskItem({
            userEmail: cleanEmail,
            sourceType: "ORDER_DELAY",
            sourceId: orderId,
            contactName: `${customer} (${phone})`,
            contactPhone: phone,
            title: `[출고지연 🔴] ${customer}님 주문 48시간 미출고 긴급 조치`,
            dueDate: new Date().toISOString().slice(0, 10),
            priority: "URGENT 🔴",
            badgeText,
          });
          existingSourceIds.add(key);
          delayedCount++;
        }
      }
    }
  } catch (err: any) {
    console.warn(`[TaskHubHelper] checkOrderDelayTasks error:`, err.message);
  }

  return { unbilledCount, delayedCount };
}

function whenSourceTypeToIcon(type: string): string {
  switch (type) {
    case "CALL_RECORDING":
      return "🎙️ 통화 녹음";
    case "MEETING_RECORDING":
      return "🎙️ 회의 녹음";
    case "MISSED_CALL":
      return "📞 부재중 전화";
    case "ORDER_DELAY":
      return "📦 주문 지연";
    case "KAKAO":
      return "💬 카카오톡";
    case "SMS":
      return "📱 문자 메시지";
    case "EMAIL":
      return "📧 이메일";
    default:
      return "📋 일반 과업";
  }
}

export interface MessageTaskExtractInput {
  userEmail: string;
  userPhone?: string;
  ftsProjectId?: string;
  sourceType: "SMS" | "KAKAO" | "EMAIL";
  message: string;
  emailSubject?: string;
  senderEmail?: string;
  contactName?: string;
  contactPhone?: string;
  chatRoomName?: string;
  timestamp?: string;
  sourceId?: string;
  deepLink?: string;
}

/**
 * AI Caller 응답 텍스트에서 2중 메타데이터 래퍼({ content: "..." }) 및 마크다운 코드 블록을 안전하게 언래핑하여 JSON 객체 반환
 */
function unwrapMessageTasksJson(rawText: string): any {
  if (!rawText) return null;
  let text = String(rawText).trim();

  // 1단계: 메타데이터 래퍼 JSON({ content: "..." }) 언래핑
  if (text.startsWith("{")) {
    try {
      const firstPass = JSON.parse(text);
      if (firstPass && typeof firstPass.content === "string") {
        text = firstPass.content.trim();
      } else if (firstPass && Array.isArray(firstPass.tasks)) {
        return firstPass;
      }
    } catch {}
  }

  // 2단계: 마크다운 코드 펜스(```json ... ```) 제거 후 파싱
  const cleaned = text
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  try {
    return JSON.parse(cleaned);
  } catch {
    const match = cleaned.match(/\{[\s\S]*\}/);
    if (match) {
      try {
        return JSON.parse(match[0]);
      } catch {}
    }
  }
  return null;
}

/**
 * 광고, OTP 인증번호, 단순 입출금/결제 알림, 택배 배송 완료, 시스템 공지, 뉴스 스크랩, 사적 잡담 등
 * 할 일 추출 제외 대상인지 판별하고, 실질적인 업무 요청 단서가 있는지 1차 고속 필터링 (Zero-Waste Token Guard)
 */
export function isActionableBusinessMessage(rawMessage: string): boolean {
  if (!rawMessage) return false;
  const text = rawMessage.replace(/^\[Web발신\]\s*/i, "").trim();
  if (text.length < 6) return false;

  // 1. 스팸/광고성 메시지 및 뉴스레터/마케팅/수신동의 안내 이메일·문자 제외
  if (
    /\(광고\)|\[광고\]|무료\s*수신거부|수신거부\s*\(?080|수신거부\s*클릭|unsubscribe|뉴스레터|newsletter|마케팅\s*수신\s*동의|수신\s*동의\s*(?:상태|내역|날짜|철회)|혜택정보|정보통신망|정보신망|광고성\s*정보|광성\s*정보|답하셔도\s*받을\s*수\s*없습니다/i.test(
      text
    )
  ) {
    return false;
  }

  // 2. 일회용 인증번호(OTP), 보안코드, 단순 로그인 알림 제외
  if (
    /인증번호|보안코드|확인코드|본인확인.*\[\d{4,6}\]|\[\d{4,6}\].*인증|verification\s*code|새로운\s*기기에서\s*로그인|보안\s*알림|본인인증이\s*완료되었습니다/i.test(
      text
    )
  ) {
    return false;
  }

  // 3. 단순 택배 수거/발송/집배송/배달 완료 시스템 알림 제외
  if (
    /택배.*배송.*완료|배달이?\s*완료되었습니다|배송이?\s*출발하였습니다|집배송\s*안내|수거되어\s*발송|딩동♬|택배입니다|택배\s*배송은\s*발송일로부터/i.test(
      text
    )
  ) {
    return false;
  }
  if (
    /(롯데택배|대한통운|한진택배|로젠택배|우체국택배|경동택배)/.test(text) &&
    /(운송장\s*번호|배송\s*예정|고객센터\s*☎?\s*15\d{2})/.test(text)
  ) {
    return false;
  }

  // 4. 순수 은행 입출금 / 카드 결제 승인 / 결제수단 등록 알림 제외
  if (
    /결제수단이?\s*(?:등록|변경|해지)되었습니다|자동이체\s*(?:등록|출금|예정)\s*안내|이용대금\s*명세서|청구서가?\s*발행/i.test(
      text
    )
  ) {
    return false;
  }
  const isBankOrCardAlert =
    /(?:신한|국민|KB|우리|하나|농협|NH|기업|IBK|카카오뱅크|토스뱅크|새마을|우체국|수협|신협|씨티|SC제일|현대카드|삼성카드|롯데카드|비씨카드|BC카드|스마일페이|네이버페이|카카오페이)[\s\S]{0,40}(?:입금|출금|승인|잔액|체크|결제|등록)/i.test(
      text
    );
  const hasHumanRequestVerb =
    /부탁|요청|주세요|주시면|바랍니다|확인해|보내주|발행해|연락주|전화주|회신/i.test(text);
  if (isBankOrCardAlert && !hasHumanRequestVerb) {
    return false;
  }

  // 5. 신문/뉴스 스크랩, 기관/보험/택시 일괄 안내 공지 제외
  if (/\(\d{1,2}월\s*\d{1,2}일\s*[가-힣]{2,8}(?:신문|경제|일보)\)|조간\s*브리핑|주요\s*뉴스\s*브리핑/.test(text)) {
    return false;
  }
  if (
    /모바일\s*갱신안내|보험\s*만기\s*안내|역량강화교육\s*안내|콜택시입니다|예약콜\s*상담\s*과정에서|고객님,\s*안녕하십니까\.\s*언제나\s*변함없이/i.test(
      text
    )
  ) {
    return false;
  }

  // 6. 사적 농담/단순 인사·안부 제외 (명시적 업무 서류·정산·일정 요청 키워드가 없는 경우)
  const hasFormalBizArtifact =
    /견적서?|발주서?|세금계산서|계산서|거래명세서|계약서|제안서|도면|샘플|정산|입금\s*확인|출고|납품|미팅|회의|방문\s*일정|콜백|회신/.test(
      text
    );
  if (/(?:맛점|굿모닝|좋은\s*아침|즐거운\s*주말|수고하셨|ㅋㅋ|ㅎㅎ|선물\s*안\s*보내)/.test(text) && !hasFormalBizArtifact) {
    return false;
  }

  // 7. 실질적인 업무 요청·회신·일정·서류·정산 단서 포함 여부 검사 (단독 '?', '오늘', '내일', '결제', '예약' 등 과잉 매칭 제거)
  const actionableCueRegex =
    /부탁|요청|주세요|주시면|바랍니다|바래요|요망|확인해|체크해|알려주|보내주|송부해|전달해|발행해|회신|답장|콜백|연락\s*주|전화\s*주|견적서?|발주서?|세금계산서|거래명세서|계약서|제안서|시안|도면|샘플|입금\s*확인|정산\s*(?:요청|부탁|확인)|환불\s*(?:요청|처리)|출고\s*(?:요청|일정|확인)|납품\s*(?:일정|요청|확인)|수정\s*(?:요청|부탁)|검토\s*(?:요청|부탁)|미팅\s*(?:일정|잡|요청|가능)|회의\s*(?:일정|요청)|방문\s*(?:일정|예정|요청)|가능한가요|가능할까요/;

  return actionableCueRegex.test(text);
}

/**
 * 메시지 본문에서 마감 기한(YYYY-MM-DD) 추론 헬퍼
 */
function inferDueDateFromText(text: string): string | undefined {
  const now = new Date();
  const kstNow = new Date(now.getTime() + 9 * 60 * 60 * 1000);
  const year = kstNow.getUTCFullYear();

  // YYYY-MM-DD 명시
  const isoMatch = text.match(/(20\d{2})[-./](\d{1,2})[-./](\d{1,2})/);
  if (isoMatch) {
    const m = isoMatch[2].padStart(2, "0");
    const d = isoMatch[3].padStart(2, "0");
    return `${isoMatch[1]}-${m}-${d}`;
  }

  // M월 D일 명시
  const mdMatch = text.match(/(\d{1,2})\s*월\s*(\d{1,2})\s*일/);
  if (mdMatch) {
    const m = mdMatch[1].padStart(2, "0");
    const d = mdMatch[2].padStart(2, "0");
    return `${year}-${m}-${d}`;
  }

  if (/오늘|당일|금일|지금\s*바로|즉시/.test(text)) {
    return kstNow.toISOString().slice(0, 10);
  }
  if (/내일|명일/.test(text)) {
    const tomorrow = new Date(kstNow.getTime() + 86400000);
    return tomorrow.toISOString().slice(0, 10);
  }
  if (/모레/.test(text)) {
    const dayAfter = new Date(kstNow.getTime() + 2 * 86400000);
    return dayAfter.toISOString().slice(0, 10);
  }
  return undefined;
}

function extractPhoneFromMessageBody(text: string): string | undefined {
  if (!text) return undefined;
  const m = text.match(
    /(?<!\d)(01[016789][-\s]?\d{3,4}[-\s]?\d{4}|02[-\s]?\d{3,4}[-\s]?\d{4}|0[3-6][1-5][-\s]?\d{3,4}[-\s]?\d{4}|0[78]0[-\s]?\d{3,4}[-\s]?\d{4}|1[568]\d{2}[-\s]?\d{4})(?!\d)/
  );
  if (!m) return undefined;
  const d = m[1].replace(/[^0-9]/g, "");
  if (d.length === 8) return `${d.slice(0, 4)}-${d.slice(4)}`;
  if (d.length === 11 && d.startsWith("0")) return `${d.slice(0, 3)}-${d.slice(3, 7)}-${d.slice(7)}`;
  if (d.length === 10 && d.startsWith("02")) return `${d.slice(0, 2)}-${d.slice(2, 6)}-${d.slice(6)}`;
  if (d.length === 10 && d.startsWith("0")) return `${d.slice(0, 3)}-${d.slice(3, 6)}-${d.slice(6)}`;
  if (d.length === 9 && d.startsWith("02")) return `${d.slice(0, 2)}-${d.slice(2, 5)}-${d.slice(5)}`;
  return m[1].trim();
}

export interface AiExtractedTaskCandidate {
  title: string;
  dueDate?: string;
  priority: string;
  badgeText?: string;
  confidence?: number;
}

/**
 * AI 할 일 추출 JSON 결과를 엄격하게 검증(isActionable + confidence >= 0.75 + 노이즈 차단)하여 통과된 항목만 반환
 */
export function filterAiExtractedTasks(
  parsed: any,
  cleanText: string,
  defaultBadge: string,
  minConfidence = MIN_AI_TASK_CONFIDENCE
): AiExtractedTaskCandidate[] {
  if (!parsed || typeof parsed !== "object") return [];
  if (parsed.isActionable === false) return [];

  const rootConfidence =
    typeof parsed.confidence === "number" && Number.isFinite(parsed.confidence)
      ? parsed.confidence
      : undefined;
  if (rootConfidence !== undefined && rootConfidence < minConfidence) {
    return [];
  }

  if (!Array.isArray(parsed.tasks)) return [];

  const out: AiExtractedTaskCandidate[] = [];
  for (const item of parsed.tasks.slice(0, 3)) {
    const t = String(item?.title || "").trim();
    if (!t || t.length < 4 || isNoiseTaskTitle(t)) continue;

    const itemConf =
      typeof item?.confidence === "number" && Number.isFinite(item.confidence)
        ? item.confidence
        : rootConfidence ?? 0.8;
    if (itemConf < minConfidence) continue;

    out.push({
      title: t,
      dueDate:
        item?.dueDate && /^\d{4}-\d{2}-\d{2}$/.test(String(item.dueDate).trim())
          ? String(item.dueDate).trim()
          : inferDueDateFromText(cleanText),
      priority: String(item?.priority || "HIGH"),
      badgeText: String(item?.badgeText || "").trim() || defaultBadge,
      confidence: itemConf,
    });
  }
  return out;
}

/**
 * 📱💬📧 수신된 문자(SMS/LMS), 카카오톡 메시지 및 이메일에서 AI가 할 일(Action Item)을 실시간 추출하여
 * 스마트 통합 할 일 허브(sheetbot_tasks + [SheetBot] 통합 할 일 대장 + 파일투시트 통합할일대장)에 자동 등록
 */
export async function extractAndCreateTasksFromMessage(
  input: MessageTaskExtractInput
): Promise<{ extractedCount: number; taskIds: number[] }> {
  const taskIds: number[] = [];
  try {
    const rawMsg = (input.message || "").trim();
    const combinedRaw = input.emailSubject
      ? `[제목: ${input.emailSubject.trim()}]\n${rawMsg}`
      : rawMsg;
    if (!isActionableBusinessMessage(combinedRaw)) {
      return { extractedCount: 0, taskIds };
    }

    const cleanText = combinedRaw.replace(/^\[Web발신\]\s*/i, "").trim();
    const senderLabel =
      input.contactName && input.contactName !== "미등록 연락처"
        ? input.contactName.trim()
        : input.chatRoomName && input.chatRoomName !== "미지정 방"
        ? input.chatRoomName.trim()
        : input.senderEmail || input.contactPhone || "고객";

    const resolvedPhone = input.contactPhone || extractPhoneFromMessageBody(cleanText);

    // 0. 개인화 AI 필터 학습 프로필 조회 (과거 2회 이상 '할일 아님' 처리된 발신자/채팅방은 0토큰 즉시 차단)
    const ignoreProfile = await getUserTaskIgnoreProfile(input.userEmail);
    if (
      shouldBlockByUserIgnoreProfile(ignoreProfile, {
        contactName: input.contactName,
        chatRoomName: input.chatRoomName,
        contactPhone: resolvedPhone,
      })
    ) {
      console.log(
        `[TaskHubHelper] 🛡️ Blocked by personalized ignore profile: ${senderLabel} (${input.sourceType})`
      );
      return { extractedCount: 0, taskIds };
    }
    const ignorePromptHint = buildIgnorePromptHint(ignoreProfile);

    const channelLabel =
      input.sourceType === "KAKAO"
        ? "카카오톡"
        : input.sourceType === "EMAIL"
        ? "이메일(Email)"
        : "문자 메시지(SMS)";
    const defaultBadge =
      input.sourceType === "KAKAO"
        ? "카톡 요청"
        : input.sourceType === "EMAIL"
        ? "이메일 요청"
        : "문자 요청";
    const todayIso = new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);

    let extractedTasks: AiExtractedTaskCandidate[] = [];

    // 1. 이지데스크 표준 AI Caller 호출 (8초 타임아웃 방어 + 2중 언래핑 + 신뢰도 게이트)
    // ⚠️ AI 실패/타임아웃 시 무차별 휴리스틱 강제 등록을 하지 않고 안전하게 스킵하여 노이즈 0% 보장
    try {
      const prompt = [
        `오늘 날짜: ${todayIso}`,
        `수신 채널: ${channelLabel}`,
        `발신자/대화방: ${senderLabel}${resolvedPhone ? ` (${resolvedPhone})` : ""}${input.senderEmail ? ` <${input.senderEmail}>` : ""}`,
        `메시지 원문:`,
        `"""`,
        cleanText.slice(0, 900),
        `"""`,
        ``,
        `[엄격한 분류 기준]`,
        `1) 할 일(isActionable=true): 수신자(본인)에게 직접적인 업무 행동(견적/자료/세금계산서 발송, 개별 회신/콜백, 본인 참여 미팅/방문 일정 확정, 발주/출고/입금/계약 검토 요청)을 요구하는 메시지만 추출하세요.`,
        `2) 할 일 아님(isActionable=false, tasks=[]): 단체방 일반 공지/뉴스 스크랩/특강·세미나 일괄 안내, 시스템 알림톡(결제수단 등록/갱신 안내/택배/인증번호), 단순 인사·안부·농담, 수신자가 직접 처리할 행동이 없는 정보 공유.`,
        `3) 확신도(confidence)를 0.0~1.0 사이 숫자로 엄격히 평가하세요. 애매하면 0.5 이하를 부여하고 tasks를 비우세요.`,
        `4) 할 일 제목(title)에는 발신자명과 핵심 행동을 50자 이내로 명확히 작성하세요 (예: "[${senderLabel}] 수정 견적서 확인 및 회신 발송").`,
        ...(ignorePromptHint ? [``, ignorePromptHint] : []),
        `JSON 형식으로만 응답:`,
        `{"isActionable":true,"confidence":0.9,"reason":"판단 근거 1줄","tasks":[{"title":"할 일 내용","dueDate":"YYYY-MM-DD 또는 빈 문자열","priority":"URGENT 또는 HIGH 또는 NORMAL","badgeText":"견적/발주 | 일정/약속 | 회신요망 | 정산/계산서 | 계약/서류 | ${defaultBadge} 중 택1","confidence":0.9}]}`,
      ].join("\n");

      const aiRes = await Promise.race([
        callAiCaller(prompt, {
          caller: "sheetbot-message-task-extractor",
          temperature: 0.1,
          maxOutputTokens: 380,
        }),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 8000)),
      ]);

      if (aiRes && aiRes.text) {
        const parsed = unwrapMessageTasksJson(aiRes.text);
        extractedTasks = filterAiExtractedTasks(parsed, cleanText, defaultBadge);
      } else {
        console.log(
          `[TaskHubHelper] ⏭️ AI task extractor timed out or empty for ${input.sourceType} (${senderLabel}). Skipping to avoid noise.`
        );
      }
    } catch (aiErr: any) {
      console.warn("[TaskHubHelper] AI task extraction skipped on error:", aiErr?.message);
    }

    if (extractedTasks.length === 0) {
      return { extractedCount: 0, taskIds };
    }

    // 2. 추출된 할 일을 sheetbot_tasks DB, [SheetBot] 통합 할 일 대장 시트, 파일투시트 통합할일대장에 등록
    const baseSourceId =
      input.sourceId ||
      `${input.sourceType}_${senderLabel}_${cleanText.slice(0, 24).replace(/\s+/g, "_")}`;

    const fullDesc = input.senderEmail && !cleanText.includes(input.senderEmail)
      ? `[발신 이메일: ${input.senderEmail}]\n${cleanText}`
      : cleanText;

    for (const task of extractedTasks) {
      const resolvedContactName =
        input.contactName && input.contactName !== "미등록 연락처"
          ? input.contactName
          : input.chatRoomName || senderLabel;

      // 크로스 채널 AI 맥락 병합: 동일 고객의 기존 PENDING 할일과 같은 용건이면 중복 카드 대신 병합
      const mergeRes = await tryMergeWithExistingPendingTask({
        userEmail: input.userEmail,
        title: task.title,
        description: fullDesc,
        sourceType: input.sourceType,
        contactName: resolvedContactName,
        contactPhone: resolvedPhone,
        dueDate: task.dueDate,
        priority: task.priority,
      });
      if (mergeRes.merged && mergeRes.targetTaskId) {
        taskIds.push(mergeRes.targetTaskId);
        continue;
      }

      const created = await createTaskItem({
        userEmail: input.userEmail,
        userPhone: input.userPhone,
        ftsProjectId: input.ftsProjectId,
        title: task.title,
        description: fullDesc,
        sourceType: input.sourceType,
        sourceId: baseSourceId,
        contactName: resolvedContactName,
        contactPhone: resolvedPhone,
        dueDate: task.dueDate,
        priority: task.priority,
        badgeText: task.badgeText || defaultBadge,
        deepLink: input.deepLink,
      });
      if (created.success && created.taskId) {
        taskIds.push(created.taskId);
      }
    }

    if (taskIds.length > 0) {
      console.log(
        `[TaskHubHelper] ✅ Extracted ${taskIds.length} task(s) from ${input.sourceType} (${senderLabel})`
      );
    }
  } catch (err: any) {
    console.warn("[TaskHubHelper] extractAndCreateTasksFromMessage error:", err?.message);
  }

  return { extractedCount: taskIds.length, taskIds };
}

// ============================================================================
// 🔗 파일투시트(FileToSheet / 파투) '통합할일대장' 및 기존 시트 양방향 할 일 연동 엔진
// ============================================================================

const userFtsPhoneCache = new Map<string, string>();
const FTS_INTERNAL_ENDPOINTS = [
  "http://127.0.0.1:4005",
  "http://localhost:4005",
  "http://127.0.0.1:3003",
  "http://127.0.0.1:4007",
  "http://127.0.0.1:3005",
  "https://file2sheet.cloud",
  "https://tunneling-service.onrender.com/t/mcp-server-fxkud1/p/FileToSheet",
];

/**
 * 시트봇 사용자 이메일 또는 명시적 전화번호로부터 파일투시트 연동 휴대폰 번호 조회 (메모리 캐싱)
 */
export async function resolveUserFtsPhoneNumber(
  userEmail: string,
  explicitPhone?: string | null
): Promise<string | null> {
  const cleanExplicit = String(explicitPhone || "").replace(/[^0-9]/g, "");
  const cleanEmail = (userEmail || "").toLowerCase().trim();

  if (cleanExplicit.length >= 10) {
    if (cleanEmail) userFtsPhoneCache.set(cleanEmail, cleanExplicit);
    return cleanExplicit;
  }

  if (!cleanEmail) return null;

  // 이메일 자체가 010xxxxxxxx@... 형태인 경우
  const emailPhoneMatch = cleanEmail.match(/^(01[016789]\d{7,8})@/);
  if (emailPhoneMatch) {
    userFtsPhoneCache.set(cleanEmail, emailPhoneMatch[1]);
    return emailPhoneMatch[1];
  }

  const cached = userFtsPhoneCache.get(cleanEmail);
  if (cached) return cached;

  try {
    // 1순위: sheetbot_users 테이블에서 phone 확인
    const userRes = await queryTable("sheetbot_users", {
      filters: { email: cleanEmail },
      limit: 5,
    }).catch(() => ({ rows: [] }));

    for (const r of userRes?.rows || []) {
      if (r.deleted_at) continue;
      const p = String(r.phone || "").replace(/[^0-9]/g, "");
      if (p.length >= 10) {
        userFtsPhoneCache.set(cleanEmail, p);
        return p;
      }
    }

    // 2순위: sheetbot_user_devices 테이블에서 phone_number 확인
    const devRes = await queryTable("sheetbot_user_devices", {
      filters: { user_email: cleanEmail },
      orderBy: "id",
      orderDirection: "DESC",
      limit: 10,
    }).catch(() => ({ rows: [] }));

    for (const d of devRes?.rows || []) {
      if (d.deleted_at) continue;
      const p = String(d.phone_number || "").replace(/[^0-9]/g, "");
      if (p.length >= 10) {
        userFtsPhoneCache.set(cleanEmail, p);
        return p;
      }
    }
  } catch (err: any) {
    console.warn("[TaskHubHelper] resolveUserFtsPhoneNumber warning:", err?.message);
  }

  return null;
}

/**
 * 다중 바이트 한글 UTF-8 문자열이 터널 청크 경계에서 쪼개져 \uFFFD()로 손상되는 현상을 원천 방지하는 직렬화 헬퍼
 */
function asciiSafeJsonStringify(obj: any): string {
  return JSON.stringify(obj).replace(/[\u007f-\uffff]/g, (c) => {
    return "\\u" + ("0000" + c.charCodeAt(0).toString(16)).slice(-4);
  });
}

function normalizeTaskTitleKey(title: string): string {
  return String(title || "")
    .replace(/\uFFFD+/g, "")
    .replace(/^\[[^\]]+\]\s*/, "")
    .replace(/[^가-힣a-zA-Z0-9]/g, "")
    .toLowerCase();
}

/**
 * 시트봇에서 생성된 할 일(단건 또는 다건)을 파일투시트 '통합할일대장' 시트에 자동 기록
 */
export async function syncTaskItemToFileToSheet(
  userEmail: string,
  taskPayload: Record<string, any> | Array<Record<string, any>>,
  options?: { phoneNumber?: string | null; projectId?: string | null }
): Promise<boolean> {
  const phone = await resolveUserFtsPhoneNumber(userEmail, options?.phoneNumber);
  const projectId = options?.projectId || "";
  if (!phone && !projectId) return false;

  const rawTasks = Array.isArray(taskPayload) ? taskPayload : [taskPayload];
  const tasks = rawTasks
    .filter((t) => t && t.title && !String(t.title).includes("\uFFFD"))
    .map((t) => ({
      ...t,
      title: String(t.title || "").replace(/\uFFFD+/g, "").trim(),
      description: t.description ? String(t.description).replace(/\uFFFD+/g, "").trim() : t.description,
    }));
  if (tasks.length === 0) return false;

  const bodyStr = asciiSafeJsonStringify({
    phoneNumber: phone || undefined,
    projectId: projectId || undefined,
    tasks,
  });

  for (const baseUrl of FTS_INTERNAL_ENDPOINTS) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3500);
      const res = await fetch(`${baseUrl}/api/inbox/tasks`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(phone ? { "x-user-phone": phone } : {}),
        },
        body: bodyStr,
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (res.ok) {
        const json = await res.json().catch(() => ({}));
        if (json?.success) return true;
      }
    } catch {
      // 다음 엔드포인트 폴백
    }
  }
  return false;
}

/**
 * 시트봇에서 완료/미완료 토글 시 파일투시트 '통합할일대장' 상태 동시 업데이트
 */
export async function syncTaskStatusToFileToSheet(
  userEmail: string,
  params: {
    taskId?: number;
    title?: string;
    status: "PENDING" | "DONE";
    phoneNumber?: string | null;
    projectId?: string | null;
  }
): Promise<boolean> {
  const phone = await resolveUserFtsPhoneNumber(userEmail, params.phoneNumber);
  const projectId = params.projectId || "";
  if (!phone && !projectId) return false;

  const bodyStr = asciiSafeJsonStringify({
    phoneNumber: phone || undefined,
    projectId: projectId || undefined,
    taskId: params.taskId,
    title: params.title ? String(params.title).replace(/\uFFFD+/g, "").trim() : undefined,
    status: params.status,
  });

  for (const baseUrl of FTS_INTERNAL_ENDPOINTS) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3500);
      const res = await fetch(`${baseUrl}/api/inbox/tasks`, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          ...(phone ? { "x-user-phone": phone } : {}),
        },
        body: bodyStr,
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (res.ok) {
        const json = await res.json().catch(() => ({}));
        if (json?.success) return true;
      }
    } catch {
      // 다음 엔드포인트 폴백
    }
  }
  return false;
}

/**
 * 파일투시트(파투)의 '통합할일대장' 및 기존 업무 시트(통화녹음, 회의록, 부재중, 문자, 카톡, 주문/견적 등)에서
 * 할 일 목록을 가져오고 시트봇 DB(sheetbot_tasks)와 양방향 동기화 수행
 */
export async function fetchAndSyncTasksFromFileToSheet(
  userEmail: string,
  options?: {
    phoneNumber?: string | null;
    projectId?: string | null;
    existingSheetBotTasks?: any[];
  }
): Promise<any[]> {
  const cleanEmail = (userEmail || "").toLowerCase().trim();
  const phone = await resolveUserFtsPhoneNumber(cleanEmail, options?.phoneNumber);
  const projectId = options?.projectId || "";
  if (!phone && !projectId) return [];

  const query = new URLSearchParams();
  if (phone) query.set("phoneNumber", phone);
  if (projectId) query.set("projectId", projectId);

  let ftsTasks: any[] = [];
  for (const baseUrl of FTS_INTERNAL_ENDPOINTS) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 4000);
      const res = await fetch(`${baseUrl}/api/inbox/tasks?${query.toString()}`, {
        method: "GET",
        headers: {
          Accept: "application/json",
          ...(phone ? { "x-user-phone": phone } : {}),
        },
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (res.ok) {
        const json = await res.json().catch(() => ({}));
        if (json?.success && Array.isArray(json.tasks)) {
          ftsTasks = json.tasks;
          break;
        }
      }
    } catch {
      // 다음 엔드포인트 폴백
    }
  }

  // 1. 시트봇에는 있으나 파투 통합할일대장에 아직 없는 과업을 파투로 백그라운드 푸시
  // (단, 파투에서 넘어온 과업(filetosheet_sync / fts_*)이나 인코딩 손상(\uFFFD) 항목은 역방향 재전송에서 제외하여 핑퐁 증식 원천 차단)
  const existingSbTasks = options?.existingSheetBotTasks || [];
  if (existingSbTasks.length > 0 && ftsTasks.length > 0) {
    const ftsNormSet = new Set(ftsTasks.map((t: any) => normalizeTaskTitleKey(t.title || "")));
    const missingInFts = existingSbTasks
      .filter((t: any) => {
        if (t.deleted_at || !t.title) return false;
        const titleStr = String(t.title).trim();
        if (titleStr.includes("\uFFFD")) return false;
        if (t.updated_by === "filetosheet_sync" || String(t.source_id || "").startsWith("fts_")) return false;
        const norm = normalizeTaskTitleKey(titleStr);
        return norm.length > 0 && !ftsNormSet.has(norm);
      })
      .slice(0, 20)
      .map((t: any) => ({
        title: t.title,
        description: t.description,
        sourceType: t.source_type,
        sourceId: t.source_id,
        contactName: t.contact_name,
        contactPhone: t.contact_phone,
        dueDate: t.due_date,
        priority: t.priority,
        status: t.status,
        badgeText: t.badge_text,
        createdAt: t.created_at,
        completedAt: t.completed_at,
      }));

    if (missingInFts.length > 0) {
      void syncTaskItemToFileToSheet(cleanEmail, missingInFts, { phoneNumber: phone, projectId }).catch(() => {});
    }
  }

  // 2. 파투 시트에서 추출/조회된 할 일 중 시트봇 DB에 없는 항목은 시트봇 DB(sheetbot_tasks)에도 적재
  if (cleanEmail && ftsTasks.length > 0) {
    const sbNormSet = new Set(existingSbTasks.map((t: any) => normalizeTaskTitleKey(t.title || "")));
    const nowStr = getKoreanTimeString();
    const rowsToInsert: any[] = [];

    for (const ft of ftsTasks) {
      const fTitle = String(ft.title || "").replace(/\uFFFD+/g, "").trim();
      const norm = normalizeTaskTitleKey(fTitle);
      if (!fTitle || !norm || sbNormSet.has(norm)) continue;
      if (isNoiseTaskTitle(fTitle, ft.description, ft.contact_phone, ft.contact_name)) continue;
      sbNormSet.add(norm);

      rowsToInsert.push({
        id: Date.now() + Math.floor(Math.random() * 10000),
        user_email: cleanEmail,
        title: fTitle,
        description: ft.description ? String(ft.description).replace(/\uFFFD+/g, "").trim() : null,
        source_type: ft.source_type || "SMS",
        source_id: ft.source_id || `fts_${Date.now()}`,
        contact_name: ft.contact_name ? String(ft.contact_name).replace(/\uFFFD+/g, "").trim() : null,
        contact_phone: ft.contact_phone || null,
        due_date: ft.due_date || null,
        priority: ft.priority || "HIGH 🟡",
        status: ft.status === "DONE" ? "DONE" : "PENDING",
        badge_text: ft.badge_text || "파투 시트 연동",
        deep_link: null,
        completed_at: ft.status === "DONE" ? ft.completed_at || nowStr : null,
        completed_by: ft.status === "DONE" ? "filetosheet" : null,
        created_at: ft.created_at || nowStr,
        updated_at: nowStr,
        updated_by: "filetosheet_sync",
      });
    }

    if (rowsToInsert.length > 0) {
      await insertRows("sheetbot_tasks", rowsToInsert).catch((e: any) =>
        console.warn("[TaskHubHelper] FTS -> sheetbot_tasks insert warning:", e?.message)
      );
    }
  }

  return ftsTasks;
}


