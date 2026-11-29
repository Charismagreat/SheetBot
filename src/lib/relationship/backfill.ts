/**
 * 🔄 시트봇(SheetBot) 기존 DB 이력(할 일 허브 · 발송/수신 로그) 원클릭 소급 분석(Backfill) 엔진
 *
 * - VIP 승인 이전에 이미 누적되어 있던 sheetbot_tasks 및 sheetbot_user_dispatch_logs를 스캔해
 *   상대방별 관계 프로필·신뢰도·위험도를 일괄 생성합니다.
 */

import { queryTable, updateRows } from "@/lib/egdesk-helpers";
import { getKoreanTimeString } from "@/lib/date-utils";
import {
  extractPhoneFromContactText,
  generateCounterpartyVerificationKit,
  ingestContactSignal,
  normalizeContactKey,
  SignalSourceType,
} from "@/lib/relationship-intelligence";
import { isAutomatedNoticeOrSpam } from "@/lib/relationship/noise-filter";
import {
  classifyRelationshipContextWithAi,
  type PreviousRelationshipState,
} from "@/lib/relationship/ai-classifier";

const IGNORE_NAMES = new Set([
  "",
  "나",
  "me",
  "회원님",
  "카카오톡",
  "시스템",
  "system",
  "알림",
  "미지정",
  "미확인",
  "unknown",
]);

const HIGH_PRECISION_RED_FLAG_PATTERNS: Array<{ label: string; re: RegExp }> = [
  { label: "개인계좌 입금 요구", re: /개인\s*계좌로?\s*(입금|송금|이체|보내|부탁)/i },
  { label: "선입금 압박", re: /선입금\s*(요구|압박|먼저|해야|부탁|안\s*되면)/i },
  { label: "현금 거래 강요", re: /현금으로만|무조건\s*현금|세금계산서\s*없이/i },
  { label: "급전 차용 요구", re: /급전\s*(빌려|좀|부탁|필요|구해)/i },
  { label: "원금·고수익 보장", re: /원금\s*보장|고수익\s*보장|무조건\s*수익/i },
  { label: "법적 분쟁·사기 경보", re: /내용증명\s*(발송|보냈|받았)|고소장|형사\s*고소|사기\s*(신고|당했|꾼|의심)|가압류|압류\s*진행/i },
];

function detectHighPrecisionRedFlags(text: string): string[] {
  if (!text) return [];
  return HIGH_PRECISION_RED_FLAG_PATTERNS.filter((p) => p.re.test(text)).map((p) => p.label);
}

function mapSourceType(raw?: string): SignalSourceType {
  const s = String(raw || "").toUpperCase();
  if (s.includes("KAKAO")) return "KAKAO";
  if (s.includes("CALL") || s.includes("VOICE") || s.includes("MISSED")) return "CALL_RECORDING";
  if (s.includes("EMAIL") || s.includes("MAIL")) return "EMAIL";
  if (s.includes("SMS") || s.includes("MMS")) return "SMS";
  if (s.includes("CARD")) return "BUSINESS_CARD";
  return "MANUAL";
}

export async function resolveSheetBotSelfTokens(userEmail: string): Promise<Set<string>> {
  const cleanEmail = String(userEmail || "").trim().toLowerCase();
  const tokens = new Set<string>();
  if (cleanEmail) {
    tokens.add(cleanEmail);
    const localPart = cleanEmail.split("@")[0];
    if (localPart) tokens.add(localPart);
  }
  try {
    const res = await queryTable("sheetbot_users", {
      filters: { email: cleanEmail },
      limit: 1,
    });
    const u = (res?.rows || []).find((r: any) => !r.deleted_at) || res?.rows?.[0];
    const name = String(u?.name || u?.nickname || "").trim().toLowerCase().replace(/\s+/g, "");
    if (name) tokens.add(name);
    const phone = String(u?.phone || u?.phone_number || "").replace(/\D/g, "");
    if (phone.length >= 10) tokens.add(phone);
  } catch {
    // 무시
  }
  return tokens;
}

export function isSheetBotSelfContact(
  tokens: Set<string>,
  name?: string | null,
  phone?: string | null,
  contactKey?: string | null
): boolean {
  const n = String(name || "").trim().toLowerCase().replace(/\s+/g, "");
  const p = String(phone || "").replace(/\D/g, "");
  const k = String(contactKey || "").trim().toLowerCase().replace(/\s+/g, "");
  if (n && tokens.has(n)) return true;
  if (p && tokens.has(p)) return true;
  if (k && tokens.has(k)) return true;
  return false;
}

export interface SheetBotBackfillSummary {
  scannedTasks: number;
  scannedLogs: number;
  processedContacts: number;
  skippedContacts: number;
  removedSelfProfiles: number;
  sampleContacts: string[];
}

export async function backfillSheetBotRelationships(
  userEmail: string,
  maxContacts = 50
): Promise<SheetBotBackfillSummary> {
  const cleanEmail = String(userEmail || "").trim().toLowerCase();
  if (!cleanEmail) {
    return {
      scannedTasks: 0,
      scannedLogs: 0,
      processedContacts: 0,
      skippedContacts: 0,
      removedSelfProfiles: 0,
      sampleContacts: [],
    };
  }

  const selfTokens = await resolveSheetBotSelfTokens(cleanEmail);
  let removedSelfProfiles = 0;
  const excludedKeys = new Set<string>();
  const existingBackfillCount = new Map<string, number>();
  const existingProfileState = new Map<string, PreviousRelationshipState>();
  try {
    const existing = await queryTable("sheetbot_contact_profiles", {
      filters: { user_email: cleanEmail },
      limit: 500,
    });
    const allExisting = existing?.rows || [];
    for (const r of allExisting) {
      const cKey = normalizeContactKey(String(r.contact_key || r.contact_name || ""));
      if (!cKey || cKey === "unknown") continue;
      if (r.deleted_at) {
        excludedKeys.add(cKey);
        continue;
      }
      if (!existingProfileState.has(cKey)) {
        const parseArr = (raw: any) => {
          try {
            const a = typeof raw === "string" ? JSON.parse(raw) : raw;
            return Array.isArray(a) ? a.map(String).filter(Boolean) : [];
          } catch {
            return [];
          }
        };
        existingProfileState.set(cKey, {
          trustScore: Number(r.final_trust_score ?? 65),
          riskScore: Number(r.final_risk_score ?? 15),
          closeness: Number(r.closeness ?? 50),
          favorability: Number(r.favorability ?? 10),
          signalCount: Number(r.signal_count ?? 1),
          lockedLabels: parseArr(r.locked_labels_json),
          autoLabels: parseArr(r.multi_labels_json),
          previousSummary: String(r.evidence_summary || ""),
          riskGrade: String(r.risk_grade || "보통"),
        });
      }
      const m = String(r.evidence_summary || "").match(/누적\s*(\d+)건/);
      if (m?.[1]) existingBackfillCount.set(cKey, Number(m[1]) || 0);
    }

    const selfOrNoiseRows = allExisting.filter(
      (r: any) =>
        !r.deleted_at &&
        (isSheetBotSelfContact(selfTokens, r.contact_name, r.phone_number, r.contact_key) ||
          isAutomatedNoticeOrSpam(r.contact_name, r.evidence_summary))
    );
    if (selfOrNoiseRows.length > 0) {
      const nowStr = getKoreanTimeString();
      for (const sr of selfOrNoiseRows) {
        const cKey = String(sr.contact_key);
        excludedKeys.add(normalizeContactKey(cKey));
        await updateRows(
          "sheetbot_contact_profiles",
          { deleted_at: nowStr, deleted_by: `auto_filter:${cleanEmail}`, updated_at: nowStr },
          { filters: { user_email: cleanEmail, contact_key: cKey } }
        );
      }
      removedSelfProfiles = selfOrNoiseRows.length;
    }
  } catch {
    // 무시
  }

  const [tasksRes, logsRes] = await Promise.all([
    queryTable("sheetbot_tasks", {
      filters: { user_email: cleanEmail },
      limit: 300,
      orderBy: "id",
      orderDirection: "DESC",
    }).catch(() => ({ rows: [] })),
    queryTable("sheetbot_user_dispatch_logs", {
      filters: { user_email: cleanEmail },
      limit: 300,
      orderBy: "id",
      orderDirection: "DESC",
    }).catch(() => ({ rows: [] })),
  ]);

  const tasks = (tasksRes?.rows || []).filter((r: any) => !r.deleted_at);
  const logs = (logsRes?.rows || []).filter((r: any) => !r.deleted_at);

  interface Agg {
    contactName: string;
    phoneNumber: string | null;
    sourceType: SignalSourceType;
    snippets: string[];
    redFlags: Set<string>;
    count: number;
    latestOccurredAt?: string;
  }

  const map = new Map<string, Agg>();

  const pushEntry = (params: {
    name: string;
    phone?: string | null;
    sourceType: SignalSourceType;
    snippet: string;
    occurredAt?: string;
  }) => {
    const cleanName = String(params.name || "").trim();
    const extractedPhone =
      extractPhoneFromContactText(params.phone || "") ||
      extractPhoneFromContactText(cleanName) ||
      extractPhoneFromContactText(params.snippet);

    const effectiveName = cleanName || extractedPhone || "";
    if (!effectiveName || IGNORE_NAMES.has(effectiveName.toLowerCase())) return;
    if (isSheetBotSelfContact(selfTokens, effectiveName, extractedPhone, effectiveName)) return;
    if (isAutomatedNoticeOrSpam(effectiveName, params.snippet)) return;
    // 마스킹만 남은 이름(예: "***")은 제외
    if (/^[\s*•\-()\[\]]+$/.test(effectiveName)) return;

    const key = (extractedPhone || effectiveName).toLowerCase().replace(/\s+/g, "");
    const flags = detectHighPrecisionRedFlags(params.snippet);
    const existing = map.get(key);
    if (existing) {
      existing.count++;
      if (!existing.phoneNumber && extractedPhone) existing.phoneNumber = extractedPhone;
      if (params.snippet && existing.snippets.length < 4) existing.snippets.push(params.snippet.slice(0, 140));
      for (const f of flags) existing.redFlags.add(f);
      if (params.occurredAt) existing.latestOccurredAt = params.occurredAt;
    } else {
      map.set(key, {
        contactName: effectiveName.slice(0, 80),
        phoneNumber: extractedPhone,
        sourceType: params.sourceType,
        snippets: params.snippet ? [params.snippet.slice(0, 140)] : [],
        redFlags: new Set(flags),
        count: 1,
        latestOccurredAt: params.occurredAt,
      });
    }
  };

  for (const t of tasks) {
    const name = String(t.contact_name || t.sender_name || t.chat_room_name || "").trim();
    const phone = String(t.contact_phone || t.phone_number || "").trim();
    const snippet = [t.title, t.description, t.summary].filter(Boolean).join(" - ");
    pushEntry({
      name,
      phone,
      sourceType: mapSourceType(t.source_type),
      snippet,
      occurredAt: String(t.created_at || ""),
    });
  }

  for (const l of logs) {
    const rawRecip = String(l.recipient || "").trim();
    // "[1:1 채팅] 홍길동 (홍*동)" 형태에서 채팅방명 우선 추출
    const roomMatch = rawRecip.match(/^\[[^\]]+\]\s*([^(]+)/);
    const name = (roomMatch?.[1] || rawRecip).trim();
    const snippet = [l.rule_name, l.content].filter(Boolean).join(" - ");
    pushEntry({
      name,
      phone: extractPhoneFromContactText(rawRecip),
      sourceType: mapSourceType(l.rule_id),
      snippet,
      occurredAt: String(l.created_at || ""),
    });
  }

  const sorted = Array.from(map.values()).sort((a, b) => b.count - a.count);
  const targets = sorted.slice(0, maxContacts);
  const skippedContacts = Math.max(0, sorted.length - targets.length);

  let processedContacts = 0;
  let skippedAlreadySynced = 0;
  let autoVerificationsCreated = 0;
  const sampleContacts: string[] = [];

  for (const c of targets) {
    const targetKey = normalizeContactKey(c.phoneNumber || c.contactName);
    if (excludedKeys.has(targetKey)) continue;
    const prevCount = existingBackfillCount.get(targetKey);
    if (prevCount !== undefined && c.count <= prevCount) {
      skippedAlreadySynced++;
      continue;
    }
    const rawContext = `[기존 이력 소급분석 · 누적 ${c.count}건] ${c.snippets.join(" | ")}`.slice(0, 1200);
    const ai = await classifyRelationshipContextWithAi({
      contactName: c.contactName,
      channel: c.sourceType,
      conversationText: rawContext,
      messageCount: c.count,
      previousState: existingProfileState.get(targetKey) || null,
    });

    if (ai.isNoticeOrSpam) {
      skippedAlreadySynced++;
      continue;
    }

    const evidenceText = ai.summary
      ? `[기존 이력 소급분석 · 누적 ${c.count}건] ${ai.summary}`.slice(0, 600)
      : rawContext.slice(0, 600);

    try {
      await ingestContactSignal({
        userEmail: cleanEmail,
        contactName: c.contactName,
        phoneNumber: c.phoneNumber || undefined,
        sourceType: c.sourceType,
        sourceRef: "backfill:history",
        multiLabels: ai.inferredLabels.length > 0 ? ai.inferredLabels : undefined,
        closeness: ai.closeness,
        favorability: ai.favorability,
        interest: ai.interest,
        riskUrgency: ai.riskUrgency,
        fraudRisk: ai.fraudRisk,
        authenticityConsistency: ai.authenticityConsistency,
        detectedRedFlags: ai.detectedRedFlags.length > 0 ? ai.detectedRedFlags : undefined,
        evidenceText,
        confidence: ai.usedAi ? 0.88 : 0.75,
        occurredAt: c.latestOccurredAt,
      });
      processedContacts++;
      if (sampleContacts.length < 8) sampleContacts.push(c.contactName);

      if (ai.needsVerification && autoVerificationsCreated < 5) {
        const cKey = normalizeContactKey(c.phoneNumber || c.contactName);
        const existingPending = await queryTable("sheetbot_contact_verifications", {
          filters: { user_email: cleanEmail, contact_key: cKey, status: "PENDING" },
          limit: 1,
        }).catch(() => ({ rows: [] }));
        const hasPending = (existingPending?.rows || []).some((r: any) => !r.deleted_at);
        if (!hasPending) {
          await generateCounterpartyVerificationKit({
            userEmail: cleanEmail,
            contactName: c.contactName,
            phoneNumber: c.phoneNumber || undefined,
            recentContextText: `${ai.detectedRedFlags.length > 0 ? `[AI 포착 위험: ${ai.detectedRedFlags.join(", ")}] ` : ""}${evidenceText}`,
            persist: true,
          }).catch(() => {});
          autoVerificationsCreated++;
        }
      }
    } catch (e: any) {
      console.warn("[SheetBotBackfill] 개별 프로필 적재 경고:", c.contactName, e?.message);
    }
  }

  return {
    scannedTasks: tasks.length,
    scannedLogs: logs.length,
    processedContacts,
    skippedContacts: skippedContacts + skippedAlreadySynced,
    removedSelfProfiles,
    sampleContacts,
  };
}
