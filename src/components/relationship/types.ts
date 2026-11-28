export interface ContactProfile {
  id: number;
  uuid?: string;
  contact_key: string;
  contact_name: string;
  phone_number?: string;
  multi_labels_json?: string;
  locked_labels_json?: string;
  closeness: number;
  favorability: number;
  interest: number;
  economic_value: number;
  risk_urgency: number;
  reliability: number;
  fraud_risk: number;
  authenticity_consistency: number;
  final_trust_score: number;
  final_risk_score: number;
  risk_grade: string;
  trend: string;
  signal_count: number;
  last_emotion_json?: string;
  evidence_summary?: string;
  last_interaction_at?: string;
}

export interface ContactSignal {
  id: number;
  source_type: string;
  source_ref?: string;
  multi_labels_json?: string;
  emotion_json?: string;
  favorability: number;
  fraud_risk: number;
  detected_red_flags_json?: string;
  evidence_text?: string;
  occurred_at?: string;
}

export interface FactCheckItem {
  id: string;
  category: string;
  question: string;
  whyImportant: string;
  passRiskDelta: number;
  failRiskDelta: number;
}

export interface TestQuestionItem {
  id: string;
  targetSuspicion: string;
  script: string;
  goodReaction: string;
  redFlagReaction: string;
}

export interface SelfCheckQuestionItem {
  id: string;
  question: string;
  options: {
    code: string;
    label: string;
    riskDelta: number;
    trustDelta: number;
  }[];
}

export interface VerificationRow {
  id?: number;
  uuid: string;
  contact_key: string;
  contact_name: string;
  trigger_reason: string;
  ai_initial_risk_score: number;
  ai_initial_trust_score: number;
  fact_checklist_json?: string;
  test_questions_json?: string;
  self_check_questions_json?: string;
  user_responses_json?: string;
  recalculated_risk_score?: number | null;
  recalculated_trust_score?: number | null;
  final_recommendation?: string | null;
  status: string;
  created_at?: string;
  completed_at?: string | null;
}

export const ALL_RELATIONSHIP_TAGS = [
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
];

export function safeJson<T>(raw: any, fallback: T): T {
  if (!raw) return fallback;
  if (typeof raw === "object") return raw as T;
  try {
    return JSON.parse(String(raw)) as T;
  } catch {
    return fallback;
  }
}

export function getGradeBadgeClass(grade: string): string {
  switch (grade) {
    case "고위험":
      return "bg-rose-500/20 text-rose-300 border-rose-500/40";
    case "주의":
      return "bg-amber-500/20 text-amber-300 border-amber-500/40";
    case "안전":
      return "bg-emerald-500/20 text-emerald-300 border-emerald-500/40";
    default:
      return "bg-sky-500/20 text-sky-300 border-sky-500/40";
  }
}
