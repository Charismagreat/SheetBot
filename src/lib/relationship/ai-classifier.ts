/**
 * 🧠 시트봇(SheetBot) 1차 AI 대화 맥락 통합 판별 엔진 (정확도 최우선)
 *
 * - 키워드 단순 추측을 배제하고, AI(callAiCaller)가 실제 대화 맥락을 직접 읽어
 *   1) 일반 공지·알림·광고 여부 (isNoticeOrSpam)
 *   2) 12대 공식 관계 태그 자동 발견 (inferredLabels)
 *   3) 맥락 기반 신뢰도·우호도·위험도·기망위험도
 *   4) 의심 검증 체크리스트 생성 필요 여부 (needsVerification: true/false)
 *   를 한 번에 정확하게 판정합니다.
 */

import { callAiCaller } from "@/lib/egdesk-helpers";
import { unwrapAiCallerJson } from "@/lib/relationship-intelligence";

const ALLOWED_TAGS = new Set([
  "가족",
  "지인",
  "잠재고객",
  "기존고객",
  "VIP",
  "거래처·공급사",
  "물류·기사",
  "파트너",
  "채권자",
  "채무자",
  "투자자",
  "전문가",
]);

export interface AiRelationshipAssessment {
  isNoticeOrSpam: boolean;
  inferredLabels: string[];
  closeness: number;
  favorability: number;
  interest: number;
  riskUrgency: number;
  fraudRisk: number;
  authenticityConsistency: number;
  needsVerification: boolean;
  detectedRedFlags: string[];
  summary: string;
  usedAi: boolean;
}

function clamp(v: any, min: number, max: number, fallback: number): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

export async function classifyRelationshipContextWithAi(params: {
  contactName: string;
  channel: string;
  conversationText: string;
  messageCount?: number;
}): Promise<AiRelationshipAssessment> {
  const fallback: AiRelationshipAssessment = {
    isNoticeOrSpam: false,
    inferredLabels: [],
    closeness: Math.min(80, 35 + Math.min(40, (params.messageCount || 1) * 4)),
    favorability: 10,
    interest: 45,
    riskUrgency: 15,
    fraudRisk: 10,
    authenticityConsistency: 75,
    needsVerification: false,
    detectedRedFlags: [],
    summary: "",
    usedAi: false,
  };

  const text = String(params.conversationText || "").trim();
  if (text.length < 4) return fallback;

  const prompt = `당신은 기업 대표(CEO)의 인맥·리스크를 정밀 분석하는 최고 수준의 관계 인텔리전스 AI입니다.
아래 상대방과의 대화/기록 맥락을 정확히 읽고 반드시 JSON 객체만 반환하세요.

[상대방 정보]
- 이름/식별자: ${params.contactName}
- 채널/출처: ${params.channel}
- 누적 기록 수: ${params.messageCount || 1}건
- 대화/기록 원문:
"""
${text.slice(0, 1500)}
"""

[엄격한 판정 원칙 — 오탐 방지 최우선]
1. isNoticeOrSpam:
   - 기업 알림톡, 개인정보 이용내역 통지, 약관 변경, 인증번호, 배송/결제/카드/은행 자동 알림, 마케팅 광고 등 실제 사람과의 대화가 아닌 일방적 공지·시스템 메시지면 true, 실제 사람과의 대화면 false.
2. needsVerification (의심 검증 체크리스트 생성 여부):
   - 매우 엄격하게 판정하세요.
   - 개발 협업/업무 논의 중 나온 "환불 기능 구현", "비밀번호", "테스트", "세션 오류", 일반적인 일정 조율, 단순 가족/지인 일상 대화는 **절대 false**이며 fraudRisk는 5~18 수준으로 평가하세요.
   - 오직 실제 금전 편취·사기 정황, 개인계좌 선입금 압박, 반복된 거짓말·약속 회피, 채무 불이행·법적 분쟁·협박 등 대표님께 실질적인 금전적·법적 피해 위험이 맥락상 뚜렷할 때만 true로 판정하세요.
3. inferredLabels:
   - 아래 12개 공식 태그 중에서 대화 맥락상 근거가 명확한 것만 0~3개 선택:
     ["가족","지인","잠재고객","기존고객","VIP","거래처·공급사","물류·기사","파트너","채권자","채무자","투자자","전문가"]
   - 근거가 불충분하면 빈 배열 [] 반환.

[반환 JSON 형식]
{
  "isNoticeOrSpam": false,
  "inferredLabels": ["파트너"],
  "closeness": 65,
  "favorability": 30,
  "interest": 60,
  "riskUrgency": 12,
  "fraudRisk": 8,
  "authenticityConsistency": 82,
  "needsVerification": false,
  "detectedRedFlags": [],
  "summary": "대화 맥락을 1문장으로 정확히 요약"
}`;

  try {
    const rawRes = await callAiCaller(prompt, {
      temperature: 0.1,
    });
    const parsed = unwrapAiCallerJson<any>(rawRes);
    if (!parsed || typeof parsed !== "object") return fallback;

    const labels = Array.isArray(parsed.inferredLabels)
      ? parsed.inferredLabels
          .map((x: any) => String(x || "").trim())
          .filter((x: string) => ALLOWED_TAGS.has(x))
          .slice(0, 3)
      : [];

    const redFlags = Array.isArray(parsed.detectedRedFlags)
      ? parsed.detectedRedFlags.map((x: any) => String(x || "").trim()).filter(Boolean).slice(0, 5)
      : [];

    const needsVerification = Boolean(parsed.needsVerification);
    return {
      isNoticeOrSpam: Boolean(parsed.isNoticeOrSpam),
      inferredLabels: labels,
      closeness: clamp(parsed.closeness, 0, 100, fallback.closeness),
      favorability: clamp(parsed.favorability, -100, 100, fallback.favorability),
      interest: clamp(parsed.interest, 0, 100, fallback.interest),
      riskUrgency: clamp(parsed.riskUrgency, 0, 100, needsVerification ? 65 : 15),
      fraudRisk: clamp(parsed.fraudRisk, 0, 100, needsVerification ? 55 : 10),
      authenticityConsistency: clamp(parsed.authenticityConsistency, 0, 100, needsVerification ? 45 : 80),
      needsVerification,
      detectedRedFlags: needsVerification ? redFlags : [],
      summary: String(parsed.summary || "").trim().slice(0, 300),
      usedAi: true,
    };
  } catch (err: any) {
    console.warn("[SheetBotAiClassifier] AI 1차 맥락 판별 폴백:", err?.message || err);
    return fallback;
  }
}
