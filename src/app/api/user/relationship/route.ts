export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { queryTable, updateRows } from "@/lib/egdesk-helpers";
import { getKoreanTimeString } from "@/lib/date-utils";
import { checkVipAccess } from "@/lib/token-wallet";
import {
  backfillSheetBotRelationships,
  isSheetBotSelfContact,
  resolveSheetBotSelfTokens,
} from "@/lib/relationship/backfill";
import { isAutomatedNoticeOrSpam } from "@/lib/relationship/noise-filter";
import { classifyRelationshipContextWithAi } from "@/lib/relationship/ai-classifier";
import {
  checkApiRateLimit,
  clampInputText,
  resolveStrictUserEmail,
} from "@/lib/api-auth-guard";
import {
  applyConfirmedPublicReputation,
  generateCounterpartyVerificationKit,
  inferContactLabelsFromMetadata,
  ingestContactSignal,
  normalizeContactKey,
  recomputeContactProfile,
  scanPublicReputation,
  submitVerificationSelfCheck,
  syncRelationshipLedgerToSheet,
} from "@/lib/relationship-intelligence";
import {
  analyzeNetworkContagion,
  buildEvidenceVaultHtml,
  buildInCallTacticalCoach,
  computeMutualPromiseLedger,
  computeRoiEmotionalMatrix,
  detectRelationshipDecayRadar,
  generatePreOutboundCoach,
  generateSelfCoachingMirror,
} from "@/lib/relationship-copilot-suite";

const checkRateLimit = checkApiRateLimit;
const clampText = clampInputText;
const resolveAuthenticatedEmail = resolveStrictUserEmail;

/**
 * GET /api/user/relationship
 * - 본인(user_email 격리)의 상대방 관계 프로필 목록 및 검증 체크리스트 조회
 * - ?contactKey=... 지정 시 해당 상대방의 상세 시그널 + 검증 체크리스트 함께 반환
 */
export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    const userEmail = await resolveAuthenticatedEmail(
      req,
      searchParams.get("userEmail") || undefined
    );
    if (!userEmail) {
      return NextResponse.json(
        { success: false, error: "인증된 사용자 이메일이 필요합니다." },
        { status: 401 }
      );
    }

    // 👑 VIP 전용 강제 게이팅 (방안 A: 비-VIP 접근 차단)
    const vipCheck = await checkVipAccess(userEmail);
    if (!vipCheck.allowed) {
      return NextResponse.json(
        {
          success: false,
          code: "VIP_REQUIRED",
          currentTier: vipCheck.tier,
          error: vipCheck.reason || "관계 코파일럿은 VIP 회원 전용 기능입니다.",
        },
        { status: 403 }
      );
    }

    const contactKeyParam = searchParams.get("contactKey");
    const viewParam = searchParams.get("view");

    if (viewParam === "suite") {
      const [decayRadar, networkContagion, roiMatrix, selfMirror] = await Promise.all([
        detectRelationshipDecayRadar({ userEmail, withAiDraft: false }),
        analyzeNetworkContagion(userEmail),
        computeRoiEmotionalMatrix(userEmail),
        generateSelfCoachingMirror(userEmail),
      ]);
      return NextResponse.json({
        success: true,
        decayRadar,
        networkContagion,
        roiMatrix,
        selfMirror,
      });
    }

    if (viewParam === "excluded") {
      const res = await queryTable("sheetbot_contact_profiles", {
        filters: { user_email: userEmail },
        orderBy: "id",
        orderDirection: "DESC",
        limit: 300,
      }).catch(() => ({ rows: [] }));
      const excluded = (res.rows || [])
        .filter((r: any) => Boolean(r.deleted_at))
        .map((r: any) => {
          const by = String(r.deleted_by || "");
          const isAuto = /^(auto_|ai_noise)/i.test(by);
          return {
            contact_key: r.contact_key,
            contact_name: String(r.contact_name || r.contact_key || ""),
            contact_phone: r.phone_number || null,
            deleted_at: String(r.deleted_at || ""),
            deleted_by: by,
            exclude_type: isAuto ? "AUTO" : "MANUAL",
          };
        })
        .sort((a: any, b: any) => {
          if (a.exclude_type !== b.exclude_type) {
            return a.exclude_type === "MANUAL" ? -1 : 1;
          }
          return String(b.deleted_at).localeCompare(String(a.deleted_at));
        });
      return NextResponse.json({ success: true, excludedProfiles: excluded });
    }

    if (contactKeyParam) {
      const contactKey = normalizeContactKey(contactKeyParam);
      const [profileRes, signalsRes, verificationsRes, promiseLedger] = await Promise.all([
        queryTable("sheetbot_contact_profiles", {
          filters: { user_email: userEmail, contact_key: contactKey },
          orderBy: "id",
          orderDirection: "DESC",
          limit: 1,
        }).catch(() => ({ rows: [] })),
        queryTable("sheetbot_contact_signals", {
          filters: { user_email: userEmail, contact_key: contactKey },
          orderBy: "id",
          orderDirection: "DESC",
          limit: 30,
        }).catch(() => ({ rows: [] })),
        queryTable("sheetbot_contact_verifications", {
          filters: { user_email: userEmail, contact_key: contactKey },
          orderBy: "id",
          orderDirection: "DESC",
          limit: 10,
        }).catch(() => ({ rows: [] })),
        computeMutualPromiseLedger({ userEmail, contactKey }).catch(() => null),
      ]);

      const profile = (profileRes.rows || []).find((r: any) => !r.deleted_at) || null;
      const verifications = (verificationsRes.rows || []).filter((r: any) => !r.deleted_at);
      let tacticalCoach = null;
      if (profile) {
        let labels: string[] = [];
        try {
          labels = JSON.parse(String(profile.multi_labels_json || "[]"));
        } catch {}
        tacticalCoach = buildInCallTacticalCoach({
          labels,
          riskGrade: profile.risk_grade || "보통",
          riskScore: Number(profile.final_risk_score ?? 20),
          trustScore: Number(profile.final_trust_score ?? 50),
          favorability: Number(profile.favorability ?? 0),
          trend: profile.trend,
          lastInteractionAt: profile.last_interaction_at || profile.updated_at,
          evidenceSummary: profile.evidence_summary,
          pendingVerificationCount: verifications.filter((v: any) => v.status === "PENDING").length,
        });
      }

      return NextResponse.json({
        success: true,
        profile,
        signals: (signalsRes.rows || []).filter((r: any) => !r.deleted_at),
        verifications,
        tacticalCoach,
        promiseLedger,
      });
    }

    const [profilesRes, pendingVerificationsRes, selfTokens] = await Promise.all([
      queryTable("sheetbot_contact_profiles", {
        filters: { user_email: userEmail },
        orderBy: "id",
        orderDirection: "DESC",
        limit: 100,
      }).catch(() => ({ rows: [] })),
      queryTable("sheetbot_contact_verifications", {
        filters: { user_email: userEmail, status: "PENDING" },
        orderBy: "id",
        orderDirection: "DESC",
        limit: 30,
      }).catch(() => ({ rows: [] })),
      resolveSheetBotSelfTokens(userEmail),
    ]);

    return NextResponse.json({
      success: true,
      profiles: (profilesRes.rows || []).filter(
        (r: any) =>
          !r.deleted_at &&
          !isSheetBotSelfContact(selfTokens, r.contact_name, r.phone_number, r.contact_key) &&
          !isAutomatedNoticeOrSpam(r.contact_name, r.evidence_summary)
      ),
      pendingVerifications: (pendingVerificationsRes.rows || []).filter(
        (r: any) => !r.deleted_at
      ),
    });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err?.message || "관계 인텔리전스 조회 실패" },
      { status: 500 }
    );
  }
}

/**
 * POST /api/user/relationship
 * action:
 *  1) "ingest_signal"         : 시그널 이벤트 적재 + 프로필 자동 재계산
 *  2) "generate_verification" : AI 상대방 의심 포인트 포착 + 맞춤 체크리스트·테스트 질문·자가 평가 질의 생성
 *  3) "submit_self_check"     : 이용자 자가 체크 응답 제출 + 동적 재평가(Re-Scoring)
 *  4) "lock_labels"           : 사용자 수동 관계 태그 확정·잠금(Override Lock)
 */
export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const userEmail = await resolveAuthenticatedEmail(req, body?.userEmail);
    if (!userEmail) {
      return NextResponse.json(
        { success: false, error: "인증된 사용자 이메일이 필요합니다." },
        { status: 401 }
      );
    }

    // 👑 VIP 전용 강제 게이팅 (방안 A: 비-VIP 접근 차단)
    const vipCheck = await checkVipAccess(userEmail);
    if (!vipCheck.allowed) {
      return NextResponse.json(
        {
          success: false,
          code: "VIP_REQUIRED",
          currentTier: vipCheck.tier,
          error: vipCheck.reason || "관계 코파일럿은 VIP 회원 전용 기능입니다.",
        },
        { status: 403 }
      );
    }

    // 🛡️ 분당 Rate Limit 체크 (AI 토큰 남용 및 DoS 방어)
    if (!checkRateLimit(`rel:${userEmail}`)) {
      return NextResponse.json(
        { success: false, error: "요청이 너무 많습니다. 잠시 후 다시 시도해 주세요." },
        { status: 429 }
      );
    }

    const action = String(body?.action || "");

    if (action === "ingest_signal") {
      if (!body.contactName) {
        return NextResponse.json(
          { success: false, error: "contactName이 필요합니다." },
          { status: 400 }
        );
      }
      const result = await ingestContactSignal({
        userEmail,
        contactName: String(body.contactName),
        phoneNumber: body.phoneNumber || null,
        sourceType: body.sourceType || "MANUAL",
        sourceRef: body.sourceRef || "",
        multiLabels: Array.isArray(body.multiLabels) ? body.multiLabels : [],
        emotion: body.emotion || null,
        closeness: body.closeness,
        favorability: body.favorability,
        interest: body.interest,
        riskUrgency: body.riskUrgency,
        fraudRisk: body.fraudRisk,
        authenticityConsistency: body.authenticityConsistency,
        flatteryDetected: Boolean(body.flatteryDetected),
        insincerityDetected: Boolean(body.insincerityDetected),
        detectedRedFlags: Array.isArray(body.detectedRedFlags)
          ? body.detectedRedFlags
          : [],
        evidenceText: body.evidenceText || "",
        confidence: body.confidence,
      });

      return NextResponse.json({ success: true, ...result });
    }

    if (action === "generate_verification") {
      if (!body.contactName) {
        return NextResponse.json(
          { success: false, error: "contactName이 필요합니다." },
          { status: 400 }
        );
      }
      const kit = await generateCounterpartyVerificationKit({
        userEmail,
        contactName: clampText(body.contactName, 120),
        phoneNumber: body.phoneNumber ? clampText(body.phoneNumber, 40) : null,
        recentContextText: clampText(body.recentContextText, 3000),
        persist: body.persist !== false,
      });
      return NextResponse.json({ success: true, kit });
    }

    if (action === "submit_self_check") {
      if (!body.verificationUuid || !body.responses) {
        return NextResponse.json(
          { success: false, error: "verificationUuid와 responses가 필요합니다." },
          { status: 400 }
        );
      }
      const evaluation = await submitVerificationSelfCheck({
        userEmail,
        verificationUuid: String(body.verificationUuid),
        responses: body.responses,
      });
      return NextResponse.json({ success: true, evaluation });
    }

    if (action === "dismiss_verification") {
      const verificationUuid = String(body.verificationUuid || "").trim();
      if (!verificationUuid) {
        return NextResponse.json({ success: false, error: "verificationUuid가 필요합니다." }, { status: 400 });
      }
      const nowStr = getKoreanTimeString();
      await updateRows(
        "sheetbot_contact_verifications",
        {
          status: "DISMISSED",
          deleted_at: nowStr,
          deleted_by: userEmail,
          updated_at: nowStr,
        },
        { filters: { user_email: userEmail, uuid: verificationUuid } }
      );
      return NextResponse.json({ success: true, dismissedUuid: verificationUuid });
    }

    if (action === "rejudge_with_ai") {
      const contactKey = normalizeContactKey(body.contactKey || body.contactName || "");
      if (!contactKey || contactKey === "unknown") {
        return NextResponse.json({ success: false, error: "재판정할 프로필 키가 필요합니다." }, { status: 400 });
      }
      const [profRes, sigRes] = await Promise.all([
        queryTable("sheetbot_contact_profiles", {
          filters: { user_email: userEmail, contact_key: contactKey },
          orderBy: "id",
          orderDirection: "DESC",
          limit: 1,
        }).catch(() => ({ rows: [] })),
        queryTable("sheetbot_contact_signals", {
          filters: { user_email: userEmail, contact_key: contactKey },
          orderBy: "id",
          orderDirection: "DESC",
          limit: 15,
        }).catch(() => ({ rows: [] })),
      ]);
      const prof = (profRes.rows || []).find((r: any) => !r.deleted_at);
      if (!prof) {
        return NextResponse.json({ success: false, error: "프로필을 찾을 수 없습니다." }, { status: 404 });
      }
      const activeSignals = (sigRes.rows || []).filter((r: any) => !r.deleted_at);
      const combinedText = [
        prof.evidence_summary ? `[현재 요약] ${prof.evidence_summary}` : "",
        ...activeSignals
          .slice(0, 10)
          .map((s: any) => `[${s.source_type || "LOG"} ${s.occurred_at || ""}] ${s.evidence_text || ""}`),
      ]
        .filter(Boolean)
        .join("\n")
        .slice(0, 1500);

      const parseArr = (raw: any) => {
        try {
          const a = typeof raw === "string" ? JSON.parse(raw) : raw;
          return Array.isArray(a) ? a.map(String).filter(Boolean) : [];
        } catch {
          return [];
        }
      };

      const ai = await classifyRelationshipContextWithAi({
        contactName: String(prof.contact_name || body.contactName || contactKey),
        channel: "종합 재판정",
        conversationText: combinedText || String(prof.contact_name || ""),
        messageCount: Math.max(1, Number(prof.signal_count || activeSignals.length || 1)),
        previousState: {
          trustScore: Number(prof.final_trust_score ?? 65),
          riskScore: Number(prof.final_risk_score ?? 15),
          closeness: Number(prof.closeness ?? 50),
          favorability: Number(prof.favorability ?? 10),
          signalCount: Number(prof.signal_count ?? 1),
          lockedLabels: parseArr(prof.locked_labels_json),
          autoLabels: parseArr(prof.multi_labels_json),
          previousSummary: String(prof.evidence_summary || ""),
          riskGrade: String(prof.risk_grade || "보통"),
        },
      });

      const finalRisk = Math.round(ai.riskUrgency * 0.55 + ai.fraudRisk * 0.45);
      const finalTrust = Math.round(ai.authenticityConsistency * 0.65 + (100 - finalRisk) * 0.35);
      const riskGrade = finalRisk >= 65 ? "고위험" : finalRisk >= 40 ? "주의" : finalRisk >= 22 ? "보통" : "안전";
      const prevTrust = Number(prof.final_trust_score ?? 65);
      const trend = finalTrust - prevTrust >= 5 ? "상승" : prevTrust - finalTrust >= 5 ? "하락" : "유지";
      const locked = parseArr(prof.locked_labels_json);
      const mergedLabels = Array.from(new Set([...locked, ...ai.inferredLabels]));
      const nowStr = getKoreanTimeString();

      const patchPayload = {
        multi_labels_json: JSON.stringify(mergedLabels),
        closeness: ai.closeness,
        favorability: ai.favorability,
        interest: ai.interest,
        risk_urgency: ai.riskUrgency,
        fraud_risk: ai.fraudRisk,
        authenticity_consistency: ai.authenticityConsistency,
        final_trust_score: finalTrust,
        final_risk_score: finalRisk,
        risk_grade: riskGrade,
        trend,
        evidence_summary: ai.summary || String(prof.evidence_summary || ""),
        updated_at: nowStr,
        updated_by: `ai_rejudge:${userEmail}`,
      };

      await updateRows("sheetbot_contact_profiles", patchPayload, {
        filters: { user_email: userEmail, contact_key: contactKey },
      });

      return NextResponse.json({
        success: true,
        profile: { ...prof, ...patchPayload },
        aiAssessment: ai,
      });
    }

    if (action === "lock_labels") {
      const contactKey = normalizeContactKey(body.contactKey || body.contactName || "");
      const lockedLabels: string[] = Array.isArray(body.lockedLabels)
        ? body.lockedLabels.map(String).filter(Boolean)
        : [];
      const existingRes = await queryTable("sheetbot_contact_profiles", {
        filters: { user_email: userEmail, contact_key: contactKey },
        orderBy: "id",
        orderDirection: "DESC",
        limit: 1,
      });
      const existing = (existingRes.rows || []).find((r: any) => !r.deleted_at);
      if (existing?.id) {
        await updateRows(
          "sheetbot_contact_profiles",
          {
            locked_labels_json: JSON.stringify(lockedLabels),
            updated_at: getKoreanTimeString(),
            updated_by: userEmail,
          },
          { ids: [Number(existing.id)] }
        );
      }
      const profile = await recomputeContactProfile(
        userEmail,
        contactKey,
        body.contactName
      );
      return NextResponse.json({ success: true, profile });
    }

    if (action === "sync_sheet") {
      const sheetRes = await syncRelationshipLedgerToSheet(userEmail);
      return NextResponse.json(sheetRes);
    }

    if (action === "backfill_historical") {
      const maxContacts = Math.min(100, Math.max(10, Number(body.maxContacts) || 50));
      const summary = await backfillSheetBotRelationships(userEmail, maxContacts);
      return NextResponse.json({ success: true, summary });
    }

    if (action === "exclude_profile") {
      const contactKey = normalizeContactKey(body.contactKey || body.contactName || "");
      if (!contactKey || contactKey === "unknown") {
        return NextResponse.json({ success: false, error: "제외할 프로필 키가 필요합니다." }, { status: 400 });
      }
      const nowStr = getKoreanTimeString();
      await updateRows(
        "sheetbot_contact_profiles",
        { deleted_at: nowStr, deleted_by: userEmail, updated_at: nowStr },
        { filters: { user_email: userEmail, contact_key: contactKey } }
      );
      return NextResponse.json({ success: true, excludedCount: 1 });
    }

    if (action === "exclude_profiles_batch") {
      const rawKeys: string[] = Array.isArray(body.contactKeys) ? body.contactKeys : [];
      const uniqueKeys = Array.from(
        new Set(rawKeys.map((k) => normalizeContactKey(String(k || ""))).filter((k) => k && k !== "unknown"))
      ).slice(0, 100);
      if (uniqueKeys.length === 0) {
        return NextResponse.json({ success: false, error: "제외할 프로필을 1명 이상 선택해 주세요." }, { status: 400 });
      }
      const nowStr = getKoreanTimeString();
      let excludedCount = 0;
      for (const cKey of uniqueKeys) {
        await updateRows(
          "sheetbot_contact_profiles",
          { deleted_at: nowStr, deleted_by: userEmail, updated_at: nowStr },
          { filters: { user_email: userEmail, contact_key: cKey } }
        );
        excludedCount++;
      }
      return NextResponse.json({ success: true, excludedCount });
    }

    if (action === "restore_profiles") {
      const rawKeys: string[] = Array.isArray(body.contactKeys) ? body.contactKeys : [];
      const uniqueKeys = Array.from(
        new Set(rawKeys.map((k) => normalizeContactKey(String(k || ""))).filter((k) => k && k !== "unknown"))
      ).slice(0, 100);
      if (uniqueKeys.length === 0) {
        return NextResponse.json({ success: false, error: "복원할 프로필을 1명 이상 선택해 주세요." }, { status: 400 });
      }
      const nowStr = getKoreanTimeString();
      let restoredCount = 0;
      for (const cKey of uniqueKeys) {
        await updateRows(
          "sheetbot_contact_profiles",
          {
            deleted_at: null,
            deleted_by: null,
            restored_at: nowStr,
            restored_by: userEmail,
            updated_at: nowStr,
          },
          { filters: { user_email: userEmail, contact_key: cKey } }
        );
        restoredCount++;
      }
      return NextResponse.json({ success: true, restoredCount });
    }

    if (action === "ingest_contacts_metadata") {
      const contacts = Array.isArray(body.contacts) ? body.contacts.slice(0, 150) : [];
      let classifiedCount = 0;
      for (const c of contacts) {
        const inferred = inferContactLabelsFromMetadata(c);
        if (inferred.labels.length === 0) continue;
        await ingestContactSignal({
          userEmail,
          contactName: String(c.name || c.mobile || "연락처"),
          phoneNumber: c.mobile || null,
          sourceType: "BUSINESS_CARD",
          sourceRef: "PHONE_CONTACTS_METADATA",
          multiLabels: inferred.labels,
          closeness: inferred.labels.includes("가족") ? 80 : inferred.labels.includes("지인") ? 60 : 25,
          favorability: inferred.labels.includes("가족") ? 50 : 15,
          interest: 40,
          riskUrgency: 10,
          fraudRisk: 0,
          authenticityConsistency: 80,
          evidenceText: inferred.evidence,
          confidence: 0.65,
        }).catch(() => {});
        classifiedCount++;
      }
      return NextResponse.json({
        success: true,
        totalReceived: contacts.length,
        classifiedCount,
      });
    }

    if (action === "scan_public_reputation") {
      if (!body.contactName) {
        return NextResponse.json(
          { success: false, error: "contactName이 필요합니다." },
          { status: 400 }
        );
      }
      const scanRes = await scanPublicReputation({
        contactName: String(body.contactName),
        phoneNumber: body.phoneNumber || null,
        affiliation: body.affiliation || "",
      });
      return NextResponse.json({ success: true, scan: scanRes });
    }

    if (action === "confirm_public_reputation") {
      if (!body.contactName || !body.item) {
        return NextResponse.json(
          { success: false, error: "contactName과 item이 필요합니다." },
          { status: 400 }
        );
      }
      const applied = await applyConfirmedPublicReputation({
        userEmail,
        contactName: String(body.contactName),
        phoneNumber: body.phoneNumber || null,
        item: body.item,
      });
      return NextResponse.json({ success: true, ...applied });
    }

    if (action === "generate_evidence_vault") {
      const cKey = String(body.contactKey || body.phoneNumber || body.contactName || "");
      if (!cKey) {
        return NextResponse.json({ success: false, error: "contactKey가 필요합니다." }, { status: 400 });
      }
      const vault = await buildEvidenceVaultHtml({ userEmail, contactKey: cKey });
      return NextResponse.json({ success: true, vault });
    }

    if (action === "decay_radar") {
      const radar = await detectRelationshipDecayRadar({
        userEmail,
        thresholdDays: Number(body.thresholdDays) || 21,
        withAiDraft: body.withAiDraft !== false,
      });
      return NextResponse.json({ success: true, decayRadar: radar });
    }

    if (action === "pre_outbound_coach") {
      const channel =
        body.channel === "CALL" || body.channel === "EMAIL" ? body.channel : "SMS";
      const coach = await generatePreOutboundCoach({
        userEmail,
        channel,
        contactKey: body.contactKey || body.phoneNumber ? clampText(body.contactKey || body.phoneNumber, 80) : undefined,
        contactName: body.contactName ? clampText(body.contactName, 120) : undefined,
        goal: clampText(body.goal, 500),
        draftSubject: clampText(body.draftSubject, 300),
        draftText: clampText(body.draftText, 3000),
      });
      return NextResponse.json({ success: true, coach });
    }

    return NextResponse.json(
      {
        success: false,
        error:
          "지원하지 않는 action입니다. (ingest_signal | generate_verification | submit_self_check | lock_labels | sync_sheet | ingest_contacts_metadata | scan_public_reputation | confirm_public_reputation)",
      },
      { status: 400 }
    );
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err?.message || "관계 인텔리전스 처리 실패" },
      { status: 500 }
    );
  }
}
