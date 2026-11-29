/**
 * 💛 시트봇 카카오톡(모바일 알림 · PC 카톡 브리지) → 관계 코파일럿 VIP 전용 비동기 자동 적재 훅
 *
 * - VIP 승인 계정에 한해서만 동작(비-VIP 회원은 즉시 반환, DB/AI 부하 0).
 * - 전화번호가 없는 카톡 상대방도 발신자명/채팅방명 기반 contact_key로 자동 프로필 생성·누적.
 * - 대화 본문에 전화번호 패턴이 포함되면 extractPhoneFromContactText로 자동 매칭.
 */

import { queryTable } from "@/lib/egdesk-helpers";
import { checkVipAccess } from "@/lib/token-wallet";
import {
  extractPhoneFromContactText,
  generateCounterpartyVerificationKit,
  ingestContactSignal,
  normalizeContactKey,
} from "@/lib/relationship-intelligence";
import { isAutomatedNoticeOrSpam } from "@/lib/relationship/noise-filter";
import {
  classifyRelationshipContextWithAi,
  type PreviousRelationshipState,
} from "@/lib/relationship/ai-classifier";

function parseJsonTags(raw: any): string[] {
  if (!raw) return [];
  try {
    const arr = typeof raw === "string" ? JSON.parse(raw) : raw;
    return Array.isArray(arr) ? arr.map(String).filter(Boolean) : [];
  } catch {
    return [];
  }
}

const IGNORE_SENDERS = new Set([
  "",
  "나",
  "me",
  "회원님",
  "카카오톡",
  "kakaotalk",
  "시스템",
  "system",
  "알림",
  "미지정 방",
]);

export async function ingestKakaoRelationshipSignalIfVip(params: {
  userEmail: string;
  roomName: string;
  senderName: string;
  message: string;
  isGroupChat?: boolean;
  mine?: boolean;
  occurredAt?: string;
  sourceRef?: string;
}): Promise<void> {
  try {
    const cleanEmail = String(params.userEmail || "").trim().toLowerCase();
    if (!cleanEmail || !cleanEmail.includes("@")) return;
    // 파투 전용 가상 이메일(@fts.local)은 파투 측 파이프라인에서 처리
    if (cleanEmail.endsWith("@fts.local") || cleanEmail.endsWith("@filetosheet.cloud")) return;

    const text = String(params.message || "").trim();
    if (text.length < 2) return;

    const vip = await checkVipAccess(cleanEmail);
    if (!vip.allowed) return;

    const rawSender = String(params.senderName || "").trim();
    const rawRoom = String(params.roomName || "").trim();
    // 본인이 직접 발신(mine=true)한 1:1 대화는 대화방명(상대방)을 대상으로 기록
    const candidateName = params.mine
      ? rawRoom
      : rawSender || rawRoom;

    if (!candidateName || IGNORE_SENDERS.has(candidateName.toLowerCase())) return;
    // 단톡방에서 본인이 보낸 메시지는 특정 상대방을 지목하기 어려우므로 스킵
    if (params.mine && params.isGroupChat) return;
    // 기업 알림톡·공지·법정 고지·인증·광고는 자동 제외
    if (isAutomatedNoticeOrSpam(candidateName, text)) return;

    const extractedPhone =
      extractPhoneFromContactText(text) ||
      extractPhoneFromContactText(candidateName) ||
      extractPhoneFromContactText(rawRoom);

    const evidencePrefix = params.isGroupChat && rawRoom && rawRoom !== candidateName
      ? `[카톡 단톡방: ${rawRoom}] `
      : "[카카오톡] ";
    const directionPrefix = params.mine ? "(내 발신) " : "";
    const evidenceText = `${evidencePrefix}${directionPrefix}${text}`.slice(0, 600);

    // 0. 직전 최종 판단 상태 조회 (수동 제외 인물은 영구 스킵, 활성 프로필은 이전 상태를 계승해 증분 판정)
    const cKey = normalizeContactKey(extractedPhone || candidateName);
    const prevRes = await queryTable("sheetbot_contact_profiles", {
      filters: { user_email: cleanEmail, contact_key: cKey },
      orderBy: "id",
      orderDirection: "DESC",
      limit: 1,
    }).catch(() => ({ rows: [] }));
    const prevRow = prevRes?.rows?.[0];
    if (prevRow?.deleted_at) return;

    const previousState: PreviousRelationshipState | null = prevRow
      ? {
          trustScore: Number(prevRow.final_trust_score ?? 65),
          riskScore: Number(prevRow.final_risk_score ?? 15),
          closeness: Number(prevRow.closeness ?? 50),
          favorability: Number(prevRow.favorability ?? 10),
          signalCount: Number(prevRow.signal_count ?? 1),
          lockedLabels: parseJsonTags(prevRow.locked_labels_json),
          autoLabels: parseJsonTags(prevRow.multi_labels_json),
          previousSummary: String(prevRow.evidence_summary || ""),
          riskGrade: String(prevRow.risk_grade || "보통"),
        }
      : null;

    // 🧠 직전 최종 판단 상태 + 이번 신규 대화(Delta)를 AI가 통합 증분 판단
    const ai = await classifyRelationshipContextWithAi({
      contactName: candidateName.slice(0, 80),
      channel: params.isGroupChat ? `카카오톡 단톡방 (${rawRoom})` : "카카오톡 1:1",
      conversationText: evidenceText,
      messageCount: 1,
      previousState,
    });

    if (ai.isNoticeOrSpam) return;

    const finalEvidence = ai.summary
      ? `${evidencePrefix}${ai.summary} | ${text}`.slice(0, 600)
      : evidenceText;

    const ingestRes = await ingestContactSignal({
      userEmail: cleanEmail,
      contactName: candidateName.slice(0, 80),
      phoneNumber: extractedPhone || undefined,
      sourceType: "KAKAO",
      sourceRef: params.sourceRef || (rawRoom ? `kakao:${rawRoom}` : "kakao"),
      multiLabels: ai.inferredLabels.length > 0 ? ai.inferredLabels : undefined,
      closeness: ai.closeness,
      favorability: ai.favorability,
      interest: ai.interest,
      riskUrgency: ai.riskUrgency,
      fraudRisk: ai.fraudRisk,
      authenticityConsistency: ai.authenticityConsistency,
      detectedRedFlags: ai.detectedRedFlags.length > 0 ? ai.detectedRedFlags : undefined,
      evidenceText: finalEvidence,
      confidence: ai.usedAi ? 0.88 : 0.72,
      occurredAt: params.occurredAt,
    });

    const lockedLabelsStr = String(ingestRes?.profile?.locked_labels_json || "");
    const isLockedFamily = lockedLabelsStr.includes('"가족"');
    if (!isLockedFamily && ai.needsVerification) {
      const cKey = normalizeContactKey(extractedPhone || candidateName);
      const existingPending = await queryTable("sheetbot_contact_verifications", {
        filters: { user_email: cleanEmail, contact_key: cKey, status: "PENDING" },
        limit: 1,
      }).catch(() => ({ rows: [] }));
      const hasPending = (existingPending?.rows || []).some((r: any) => !r.deleted_at);
      if (!hasPending) {
        await generateCounterpartyVerificationKit({
          userEmail: cleanEmail,
          contactName: candidateName.slice(0, 80),
          phoneNumber: extractedPhone || undefined,
          recentContextText: `${ai.detectedRedFlags.length > 0 ? `[AI 포착 위험: ${ai.detectedRedFlags.join(", ")}] ` : ""}${finalEvidence}`,
          persist: true,
        }).catch((e) => console.warn("[RelationshipKakaoHook] 자동 검증 생성 경고:", e?.message));
      }
    }
  } catch (err: any) {
    console.warn("[RelationshipKakaoHook] 비동기 적재 경고:", err?.message || err);
  }
}
