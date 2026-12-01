import { queryTable, callUserDataTool, callAiCaller } from "@/lib/egdesk-helpers";
import { realtimeHub } from "@/lib/realtime-hub";
import { getKoreanTimeString } from "@/lib/date-utils";

/**
 * AI Caller 2중 언래핑 JSON 파서 (메타데이터 래퍼 { content: "..." } + 코드펜스 제거)
 */
export function unwrapAiJsonObject(rawText: string): any {
  if (!rawText) return null;
  let text = String(rawText).trim();
  if (text.startsWith("{")) {
    try {
      const first = JSON.parse(text);
      if (first && typeof first.content === "string") {
        text = first.content.trim();
      } else if (first && typeof first === "object") {
        return first;
      }
    } catch {}
  }
  const cleaned = text
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const m = cleaned.match(/\{[\s\S]*\}/);
    if (m) {
      try {
        return JSON.parse(m[0]);
      } catch {}
    }
  }
  return null;
}

function normalizeContactKey(raw?: string | null): string {
  return String(raw || "")
    .replace(/\uFFFD+/g, "")
    .replace(/\([^)]*\)/g, "")
    .replace(/[^가-힣a-zA-Z0-9]/g, "")
    .toLowerCase()
    .trim();
}

function normalizePhoneDigits(raw?: string | null): string {
  return String(raw || "").replace(/[^0-9]/g, "");
}

// ============================================================================
// 1. 개인화 AI 필터 학습 ("할일 아님" 피드백 기반)
// ============================================================================

export interface UserTaskIgnoreProfile {
  contactIgnoreCounts: Map<string, number>;
  recentIgnoredTitles: string[];
  fetchedAt: number;
}

const ignoreProfileCache = new Map<string, UserTaskIgnoreProfile>();
const IGNORE_PROFILE_TTL_MS = 5 * 60 * 1000; // 5분 캐시

export function invalidateIgnoreProfileCache(userEmail: string): void {
  ignoreProfileCache.delete(userEmail.toLowerCase().trim());
}

/**
 * 사용자가 "할일 아님(user_not_a_task)"으로 표시한 과거 이력을 집계하여 개인화 차단 프로필 생성
 */
export async function getUserTaskIgnoreProfile(userEmail: string): Promise<UserTaskIgnoreProfile> {
  const cleanEmail = userEmail.toLowerCase().trim();
  const cached = ignoreProfileCache.get(cleanEmail);
  if (cached && Date.now() - cached.fetchedAt < IGNORE_PROFILE_TTL_MS) {
    return cached;
  }

  const contactIgnoreCounts = new Map<string, number>();
  const recentIgnoredTitles: string[] = [];

  try {
    const res = await queryTable("sheetbot_tasks", {
      filters: {
        user_email: cleanEmail,
        deleted_by: "user_not_a_task",
      },
      orderBy: "id",
      orderDirection: "DESC",
      limit: 60,
    }).catch(() => ({ rows: [] }));

    for (const row of res.rows || []) {
      const cKey = normalizeContactKey(row.contact_name);
      if (cKey.length >= 2) {
        contactIgnoreCounts.set(cKey, (contactIgnoreCounts.get(cKey) || 0) + 1);
      }
      const pDigits = normalizePhoneDigits(row.contact_phone);
      if (pDigits.length >= 8) {
        contactIgnoreCounts.set(pDigits, (contactIgnoreCounts.get(pDigits) || 0) + 1);
      }
      const title = String(row.title || "").trim();
      if (title && recentIgnoredTitles.length < 8) {
        recentIgnoredTitles.push(title.slice(0, 60));
      }
    }
  } catch (err: any) {
    console.warn("[TaskAiIntel] getUserTaskIgnoreProfile warning:", err?.message);
  }

  const profile: UserTaskIgnoreProfile = {
    contactIgnoreCounts,
    recentIgnoredTitles,
    fetchedAt: Date.now(),
  };
  ignoreProfileCache.set(cleanEmail, profile);
  return profile;
}

/**
 * 동일 발신자/채팅방이 사용자에 의해 2회 이상 "할일 아님" 처리된 경우 AI 호출 전 즉시 차단 (0토큰)
 */
export function shouldBlockByUserIgnoreProfile(
  profile: UserTaskIgnoreProfile,
  candidates: { contactName?: string; chatRoomName?: string; contactPhone?: string },
  threshold = 2
): boolean {
  const keys = [
    normalizeContactKey(candidates.contactName),
    normalizeContactKey(candidates.chatRoomName),
    normalizePhoneDigits(candidates.contactPhone),
  ].filter((k) => k.length >= 2);

  for (const k of keys) {
    if ((profile.contactIgnoreCounts.get(k) || 0) >= threshold) {
      return true;
    }
  }
  return false;
}

/**
 * AI 프롬프트에 주입할 개인화 무시 패턴 힌트 생성
 */
export function buildIgnorePromptHint(profile: UserTaskIgnoreProfile): string {
  if (!profile.recentIgnoredTitles.length) return "";
  return [
    `[사용자 개인화 학습: 과거 '할일 아님'으로 제외한 패턴]`,
    ...profile.recentIgnoredTitles.slice(0, 5).map((t) => `- ${t}`),
    `위와 유사한 성격의 공지·알림·잡담·비업무 메시지는 반드시 isActionable=false로 제외하세요.`,
  ].join("\n");
}

// ============================================================================
// 2. 크로스 채널 AI 맥락 병합 (Cross-Channel Threading)
// ============================================================================

const CORE_STOPWORDS = new Set([
  "확인",
  "요청",
  "부탁",
  "안내",
  "연락",
  "회신",
  "요망",
  "관련",
  "진행",
  "처리",
  "오늘",
  "내일",
  "고객",
  "대표",
  "팀장",
  "부장",
]);

export function extractCoreBusinessTokens(text: string): Set<string> {
  const tokens = String(text || "")
    .replace(/\[[^\]]+\]/g, " ")
    .replace(/[^가-힣a-zA-Z0-9\s]/g, " ")
    .split(/\s+/)
    .map((w) => w.trim().toLowerCase())
    .filter((w) => w.length >= 2 && !CORE_STOPWORDS.has(w));
  return new Set(tokens);
}

export function hasPotentialMergeOverlap(
  existingTask: { title?: string; source_type?: string },
  incoming: { title: string; sourceType: string }
): boolean {
  // 부재중 전화 이후 문자/카톡/통화가 이어진 경우 병합 후보
  if (existingTask.source_type === "MISSED_CALL" && incoming.sourceType !== "MISSED_CALL") {
    return true;
  }
  const existingTokens = extractCoreBusinessTokens(existingTask.title || "");
  const incomingTokens = extractCoreBusinessTokens(incoming.title || "");
  let overlap = 0;
  for (const tok of incomingTokens) {
    if (existingTokens.has(tok)) overlap++;
  }
  return overlap >= 1;
}

export interface MergeDecision {
  shouldMerge: boolean;
  targetTaskId?: number;
  mergedTitle?: string;
  confidence: number;
}

export function parseMergeDecisionResponse(
  parsed: any,
  candidateIds: Set<number>,
  minConfidence = 0.78
): MergeDecision {
  if (!parsed || parsed.shouldMerge !== true) {
    return { shouldMerge: false, confidence: 0 };
  }
  const targetId = Number(parsed.targetTaskId);
  const conf = typeof parsed.confidence === "number" ? parsed.confidence : 0;
  const mergedTitle = String(parsed.mergedTitle || "").trim();
  if (!candidateIds.has(targetId) || conf < minConfidence || mergedTitle.length < 4) {
    return { shouldMerge: false, confidence: conf };
  }
  return {
    shouldMerge: true,
    targetTaskId: targetId,
    mergedTitle: mergedTitle.slice(0, 80),
    confidence: conf,
  };
}

/**
 * 동일 고객의 기존 PENDING 할일과 같은 용건인지 AI로 판별하여 중복 카드 대신 기존 카드에 타임라인 병합
 */
export async function tryMergeWithExistingPendingTask(input: {
  userEmail: string;
  title: string;
  description?: string;
  sourceType: string;
  contactName?: string;
  contactPhone?: string;
  dueDate?: string;
  priority?: string;
}): Promise<{ merged: boolean; targetTaskId?: number }> {
  const cKey = normalizeContactKey(input.contactName);
  const pDigits = normalizePhoneDigits(input.contactPhone);
  if (cKey.length < 2 && pDigits.length < 8) {
    return { merged: false };
  }

  try {
    const cleanEmail = input.userEmail.toLowerCase().trim();
    const res = await queryTable("sheetbot_tasks", {
      filters: { user_email: cleanEmail, status: "PENDING" },
      orderBy: "id",
      orderDirection: "DESC",
      limit: 40,
    }).catch(() => ({ rows: [] }));

    const sameCustomerTasks = (res.rows || [])
      .filter((r: any) => {
        if (r.deleted_at) return false;
        const rName = normalizeContactKey(r.contact_name);
        const rPhone = normalizePhoneDigits(r.contact_phone);
        const phoneMatch = pDigits.length >= 8 && rPhone.length >= 8 && (rPhone.includes(pDigits) || pDigits.includes(rPhone));
        const nameMatch = cKey.length >= 2 && rName.length >= 2 && (rName === cKey || rName.includes(cKey) || cKey.includes(rName));
        return phoneMatch || nameMatch;
      })
      .filter((r: any) => hasPotentialMergeOverlap(r, { title: input.title, sourceType: input.sourceType }))
      .slice(0, 5);

    if (sameCustomerTasks.length === 0) {
      return { merged: false };
    }

    const candidateList = sameCustomerTasks.map((r: any) => ({
      id: Number(r.id),
      sourceType: String(r.source_type || ""),
      title: String(r.title || ""),
      dueDate: r.due_date || "",
    }));

    const prompt = [
      `동일 고객의 신규 할 일 후보가 기존 미완료 할 일과 '같은 업무 용건'인지 판별하세요.`,
      `기존 미완료 할 일: ${JSON.stringify(candidateList)}`,
      `신규 할 일 후보: ${JSON.stringify({ sourceType: input.sourceType, title: input.title, dueDate: input.dueDate || "" })}`,
      `규칙:`,
      `- 같은 용건의 후속 연락/수정 요청/부재중 후 문자 설명이면 shouldMerge=true로 설정하고 targetTaskId와 통합된 최신 제목(mergedTitle, 55자 이내)을 반환하세요.`,
      `- 서로 다른 별개의 업무 건이면 shouldMerge=false를 반환하세요.`,
      `JSON만 응답: {"shouldMerge":true,"targetTaskId":123,"mergedTitle":"통합 할 일 제목","confidence":0.88}`,
    ].join("\n");

    const aiRes = await Promise.race([
      callAiCaller(prompt, {
        caller: "sheetbot-task-cross-channel-merge",
        temperature: 0.1,
        maxOutputTokens: 220,
      }),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 5000)),
    ]);

    if (!aiRes || !aiRes.text) return { merged: false };
    const parsed = unwrapAiJsonObject(aiRes.text);
    const candidateIds = new Set<number>(sameCustomerTasks.map((r: any) => Number(r.id)));
    const decision = parseMergeDecisionResponse(parsed, candidateIds);
    if (!decision.shouldMerge || !decision.targetTaskId) {
      return { merged: false };
    }

    const targetRow = sameCustomerTasks.find((r: any) => Number(r.id) === decision.targetTaskId);
    const nowStr = getKoreanTimeString();
    const prevDesc = String(targetRow?.description || "").trim();
    const appendLine = `[${nowStr} · ${input.sourceType} 병합] ${input.title}${input.description ? `\n${input.description.slice(0, 200)}` : ""}`;
    const mergedDesc = prevDesc ? `${prevDesc}\n---\n${appendLine}` : appendLine;

    await callUserDataTool("user_data_update_rows", {
      tableName: "sheetbot_tasks",
      filters: { id: String(decision.targetTaskId), user_email: cleanEmail },
      updates: {
        title: decision.mergedTitle || targetRow?.title,
        description: mergedDesc.slice(0, 1500),
        due_date: input.dueDate || targetRow?.due_date || null,
        priority: input.priority || targetRow?.priority || "HIGH 🟡",
        updated_at: nowStr,
        updated_by: "ai-context-merge",
      },
    }).catch(() => {});

    realtimeHub.notifyTableChanged("sheetbot_tasks");
    console.log(
      `[TaskAiIntel] 🔗 Merged incoming task into #${decision.targetTaskId}: "${decision.mergedTitle}"`
    );
    return { merged: true, targetTaskId: decision.targetTaskId };
  } catch (err: any) {
    console.warn("[TaskAiIntel] tryMergeWithExistingPendingTask warning:", err?.message);
    return { merged: false };
  }
}

// ============================================================================
// 3. AI 자동 완료 감지 (Auto-Close Detection from Outbound Messages)
// ============================================================================

/**
 * 발신 메시지/통화에서 기존 할 일을 완료했음을 시사하는 1차 고속 단서 감지
 */
export function hasOutboundCompletionCue(text: string): boolean {
  if (!text || text.trim().length < 4) return false;
  return /보내드렸|송부(?:드렸|했|완료)|발송(?:드렸|했|완료)|발행(?:드렸|했|완료)|전달(?:드렸|했|완료)|입금\s*(?:확인|완료)|출고\s*(?:완료|했)|납품\s*(?:완료|했)|처리\s*(?:완료|했)|회신(?:드렸|했)|수정(?:해서|하여)\s*보내|첨부(?:드렸|했)|결제\s*확인\s*완료/i.test(
    text
  );
}

export function parseAutoCloseResponse(
  parsed: any,
  candidateIds: Set<number>,
  minConfidence = 0.8
): Array<{ id: number; reason: string }> {
  if (!parsed || !Array.isArray(parsed.completed)) return [];
  const out: Array<{ id: number; reason: string }> = [];
  for (const item of parsed.completed) {
    const id = Number(item?.id);
    const conf = typeof item?.confidence === "number" ? item.confidence : 0;
    if (candidateIds.has(id) && conf >= minConfidence) {
      out.push({
        id,
        reason: String(item?.reason || "발신 내역 기반 AI 자동완료").slice(0, 50),
      });
    }
  }
  return out;
}

/**
 * 발신 문자/카톡/이메일/통화 내용으로 기존 PENDING 할일이 해결되었는지 AI로 판별하여 자동 DONE 처리
 */
export async function detectAndAutoCloseTasksFromOutbound(input: {
  userEmail: string;
  outboundText: string;
  contactName?: string;
  contactPhone?: string;
  channel: "SMS" | "KAKAO" | "EMAIL" | "CALL";
}): Promise<{ closedCount: number; closedIds: number[] }> {
  if (!hasOutboundCompletionCue(input.outboundText)) {
    return { closedCount: 0, closedIds: [] };
  }

  const cKey = normalizeContactKey(input.contactName);
  const pDigits = normalizePhoneDigits(input.contactPhone);
  if (cKey.length < 2 && pDigits.length < 8) {
    return { closedCount: 0, closedIds: [] };
  }

  try {
    const cleanEmail = input.userEmail.toLowerCase().trim();
    const res = await queryTable("sheetbot_tasks", {
      filters: { user_email: cleanEmail, status: "PENDING" },
      orderBy: "id",
      orderDirection: "DESC",
      limit: 40,
    }).catch(() => ({ rows: [] }));

    const pendingForContact = (res.rows || [])
      .filter((r: any) => {
        if (r.deleted_at) return false;
        const rName = normalizeContactKey(r.contact_name);
        const rPhone = normalizePhoneDigits(r.contact_phone);
        const phoneMatch = pDigits.length >= 8 && rPhone.length >= 8 && (rPhone.includes(pDigits) || pDigits.includes(rPhone));
        const nameMatch = cKey.length >= 2 && rName.length >= 2 && (rName === cKey || rName.includes(cKey) || cKey.includes(rName));
        return phoneMatch || nameMatch;
      })
      .slice(0, 6);

    if (pendingForContact.length === 0) {
      return { closedCount: 0, closedIds: [] };
    }

    const compactTasks = pendingForContact.map((r: any) => ({
      id: Number(r.id),
      title: String(r.title || ""),
      sourceType: String(r.source_type || ""),
    }));

    const prompt = [
      `사용자가 고객(${input.contactName || input.contactPhone})에게 보낸 발신 내역(${input.channel})을 보고, 아래 미완료 할 일 중 명확히 완료된 항목만 선별하세요.`,
      `발신 내역: """${input.outboundText.slice(0, 400)}"""`,
      `미완료 할 일 목록: ${JSON.stringify(compactTasks)}`,
      `규칙: 확실하게 해결된 과업만 confidence >= 0.8로 포함하고, 애매하면 빈 배열을 반환하세요.`,
      `JSON만 응답: {"completed":[{"id":123,"confidence":0.92,"reason":"견적서 발송 완료 확인"}]}`,
    ].join("\n");

    const aiRes = await Promise.race([
      callAiCaller(prompt, {
        caller: "sheetbot-task-auto-close",
        temperature: 0.1,
        maxOutputTokens: 250,
      }),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 5000)),
    ]);

    if (!aiRes || !aiRes.text) return { closedCount: 0, closedIds: [] };
    const parsed = unwrapAiJsonObject(aiRes.text);
    const candidateIds = new Set<number>(pendingForContact.map((r: any) => Number(r.id)));
    const matched = parseAutoCloseResponse(parsed, candidateIds);

    if (matched.length === 0) return { closedCount: 0, closedIds: [] };

    const nowStr = getKoreanTimeString();
    const closedIds: number[] = [];
    for (const m of matched) {
      await callUserDataTool("user_data_update_rows", {
        tableName: "sheetbot_tasks",
        filters: { id: String(m.id), user_email: cleanEmail },
        updates: {
          status: "DONE",
          completed_at: nowStr,
          completed_by: "ai-auto-close",
          updated_at: nowStr,
          updated_by: "ai-auto-close",
          badge_text: "AI 자동완료",
        },
      }).catch(() => {});
      closedIds.push(m.id);
    }

    if (closedIds.length > 0) {
      realtimeHub.notifyTableChanged("sheetbot_tasks");
      console.log(`[TaskAiIntel] ✅ AI auto-closed ${closedIds.length} task(s):`, closedIds);
    }

    return { closedCount: closedIds.length, closedIds };
  } catch (err: any) {
    console.warn("[TaskAiIntel] detectAndAutoCloseTasksFromOutbound warning:", err?.message);
    return { closedCount: 0, closedIds: [] };
  }
}

// ============================================================================
// 4. Phase 3: 관계 인텔리전스 연동 AI 우선순위 스코어링, 오늘의 Top 3, 원탭 실행 초안
// ============================================================================

export interface ContactProfileBrief {
  contact_name?: string | null;
  phone_number?: string | null;
  economic_value?: number | null;
  risk_urgency?: number | null;
  closeness?: number | null;
  multi_labels_json?: string | null;
}

export interface SmartQuickAction {
  type: "CALENDAR" | "QUOTE" | "CALLBACK" | "REPLY";
  label: string;
  calendarUrl?: string;
  prefillCustomer?: string;
  prefillPhone?: string;
}

export interface RankedTaskItem {
  id: number;
  title: string;
  contact_name?: string | null;
  contact_phone?: string | null;
  due_date?: string | null;
  priority?: string | null;
  source_type?: string | null;
  badge_text?: string | null;
  created_at?: string | null;
  score: number;
  reasons: string[];
  quickAction: SmartQuickAction;
}

/**
 * 할 일 유형별 원탭 실행 액션(구글 캘린더 초안, 견적/정산 프리필, 콜백, AI 답장) 추론
 */
export function inferSmartQuickAction(task: {
  title?: string | null;
  description?: string | null;
  due_date?: string | null;
  source_type?: string | null;
  contact_name?: string | null;
  contact_phone?: string | null;
}): SmartQuickAction {
  const text = `${task.title || ""} ${task.description || ""}`;
  const customer = String(task.contact_name || "").trim();
  const phone = String(task.contact_phone || "").trim();

  if (/미팅|회의|방문|약속|일정|세미나|인터뷰/.test(text)) {
    const cleanDate = /^\d{4}-\d{2}-\d{2}$/.test(String(task.due_date || ""))
      ? String(task.due_date).replace(/-/g, "")
      : new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10).replace(/-/g, "");
    const titleParam = encodeURIComponent(String(task.title || "비즈니스 일정").slice(0, 60));
    const detailsParam = encodeURIComponent(
      `고객: ${customer || "-"}${phone ? ` (${phone})` : ""}\n${String(task.description || "").slice(0, 200)}`
    );
    return {
      type: "CALENDAR",
      label: "📅 캘린더 등록",
      calendarUrl: `https://calendar.google.com/calendar/render?action=TEMPLATE&text=${titleParam}&dates=${cleanDate}T090000/${cleanDate}T100000&details=${detailsParam}`,
      prefillCustomer: customer || undefined,
      prefillPhone: phone || undefined,
    };
  }

  if (/견적|발주|세금계산서|계산서|거래명세서|정산|입금/.test(text)) {
    return {
      type: "QUOTE",
      label: "📑 견적·정산 처리",
      prefillCustomer: customer || undefined,
      prefillPhone: phone || undefined,
    };
  }

  if (task.source_type === "MISSED_CALL" || /콜백|부재중|재통화|전화\s*요망/.test(text)) {
    return {
      type: "CALLBACK",
      label: "📞 바로 콜백",
      prefillCustomer: customer || undefined,
      prefillPhone: phone || undefined,
    };
  }

  return {
    type: "REPLY",
    label: "🤖 AI 답장 추천",
    prefillCustomer: customer || undefined,
    prefillPhone: phone || undefined,
  };
}

/**
 * 관계 인텔리전스(VIP/경제적 가치/리스크) + 마감 임박도 + 방치 기간을 종합하여
 * 실질 비즈니스 중요도 순으로 할 일을 랭킹하고 오늘의 핵심 Top 3 선정
 */
export function scoreAndRankTasksWithProfile(
  pendingTasks: any[],
  contactProfiles: ContactProfileBrief[],
  todayIso: string
): { ranked: RankedTaskItem[]; top3: RankedTaskItem[]; staleCount: number } {
  const profileByName = new Map<string, ContactProfileBrief>();
  const profileByPhone = new Map<string, ContactProfileBrief>();

  for (const p of contactProfiles || []) {
    const nk = normalizeContactKey(p.contact_name);
    if (nk.length >= 2) profileByName.set(nk, p);
    const pk = normalizePhoneDigits(p.phone_number);
    if (pk.length >= 8) profileByPhone.set(pk, p);
  }

  const todayMs = new Date(`${todayIso}T00:00:00+09:00`).getTime();
  const threeDaysMs = 3 * 24 * 60 * 60 * 1000;
  let staleCount = 0;

  const ranked: RankedTaskItem[] = (pendingTasks || []).map((t: any) => {
    let score = 0;
    const reasons: string[] = [];

    // 1. 기본 우선순위
    const prio = String(t.priority || "").toUpperCase();
    if (prio.includes("URGENT") || prio.includes("긴급")) {
      score += 40;
      reasons.push("긴급 과업");
    } else if (prio.includes("HIGH") || prio.includes("높음")) {
      score += 25;
    } else {
      score += 10;
    }

    // 2. 마감 임박도
    const due = String(t.due_date || "").trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(due)) {
      const dueMs = new Date(`${due}T00:00:00+09:00`).getTime();
      const diffDays = Math.round((dueMs - todayMs) / (24 * 60 * 60 * 1000));
      if (diffDays < 0) {
        score += 40;
        reasons.push(`마감 ${Math.abs(diffDays)}일 경과`);
      } else if (diffDays === 0) {
        score += 35;
        reasons.push("오늘 마감");
      } else if (diffDays === 1) {
        score += 20;
        reasons.push("내일 마감");
      }
    } else if (due.includes("오늘")) {
      score += 35;
      reasons.push("오늘 마감");
    }

    // 3. 3일 이상 방치된 장기 미완료 과업 가중치
    const createdStr = String(t.created_at || "").trim();
    if (createdStr) {
      const createdMs = new Date(createdStr.replace(" ", "T")).getTime();
      if (Number.isFinite(createdMs) && todayMs - createdMs >= threeDaysMs) {
        score += 15;
        staleCount++;
        reasons.push("3일+ 미처리");
      }
    }

    // 4. 관계 인텔리전스 프로필 가중치 (VIP / 경제적 가치 / 리스크)
    const nk = normalizeContactKey(t.contact_name);
    const pk = normalizePhoneDigits(t.contact_phone);
    const matchedProfile = (pk.length >= 8 ? profileByPhone.get(pk) : undefined) || (nk.length >= 2 ? profileByName.get(nk) : undefined);

    if (matchedProfile) {
      const econ = Number(matchedProfile.economic_value || 0);
      const risk = Number(matchedProfile.risk_urgency || 0);
      const labels = String(matchedProfile.multi_labels_json || "");
      if (econ >= 70 || /VIP|핵심|주요거래처/i.test(labels)) {
        score += 20;
        reasons.push("VIP·핵심고객");
      }
      if (risk >= 60) {
        score += 15;
        reasons.push("리스크 주의");
      }
    }

    if (reasons.length === 0) reasons.push("일반 업무");

    return {
      id: Number(t.id),
      title: String(t.title || ""),
      contact_name: t.contact_name || null,
      contact_phone: t.contact_phone || null,
      due_date: t.due_date || null,
      priority: t.priority || null,
      source_type: t.source_type || null,
      badge_text: t.badge_text || null,
      created_at: t.created_at || null,
      score,
      reasons,
      quickAction: inferSmartQuickAction(t),
    };
  });

  ranked.sort((a, b) => b.score - a.score || b.id - a.id);

  return {
    ranked,
    top3: ranked.slice(0, 3),
    staleCount,
  };
}

