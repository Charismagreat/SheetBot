import { callSheetsTool, queryTable } from "@/lib/egdesk-helpers";
import { getWorkspaceCallOptionsForEmail } from "@/lib/auth";
import { resolveUserSpreadsheet } from "@/lib/sheet-binding-helper";

function safeParseJson<T>(raw: any, fallback: T): T {
  if (!raw) return fallback;
  if (typeof raw === "object") return raw as T;
  try {
    return JSON.parse(String(raw)) as T;
  } catch {
    return fallback;
  }
}

/**
 * 구글 시트 [SheetBot] 관계 인텔리전스 대장 자동 동기화
 */
export async function syncRelationshipLedgerToSheet(userEmail: string): Promise<{
  success: boolean;
  spreadsheetId: string;
  spreadsheetUrl: string;
  syncedCount: number;
}> {
  const cleanEmail = userEmail.toLowerCase().trim();
  const callOptions = await getWorkspaceCallOptionsForEmail(cleanEmail).catch(() => ({}));

  const resolved = await resolveUserSpreadsheet({
    userEmail: cleanEmail,
    sheetType: "RELATIONSHIP_COPILOT",
    defaultTitle: "[SheetBot] 관계 인텔리전스 대장",
    preferOAuth: true,
    callOptions,
  });

  const profilesRes = await queryTable("sheetbot_contact_profiles", {
    filters: { user_email: cleanEmail },
    orderBy: "id",
    orderDirection: "DESC",
    limit: 200,
  }).catch(() => ({ rows: [] }));

  const profiles = (profilesRes.rows || []).filter((r: any) => !r.deleted_at);

  const headers = [
    "상대방명",
    "전화번호",
    "다중 관계 태그",
    "위험 등급",
    "최종 신뢰도",
    "최종 위험도",
    "친밀도",
    "우호도",
    "관심도",
    "기망위험",
    "진정성",
    "추세",
    "최근 음성 감정",
    "근거 및 요약",
    "최종 갱신일시",
  ];

  const rows = profiles.map((p: any) => {
    const labels = safeParseJson<string[]>(p.multi_labels_json, []).join(", ") || "미분류";
    const emo = safeParseJson<any>(p.last_emotion_json, null);
    const emoText = emo?.primaryEmotion
      ? `${emo.primaryEmotion} (밸런스 ${emo.valence ?? 0})`
      : "-";
    return [
      String(p.contact_name || p.contact_key || ""),
      p.phone_number ? `'${String(p.phone_number)}` : "-",
      labels,
      String(p.risk_grade || "보통"),
      Number(p.final_trust_score ?? 50),
      Number(p.final_risk_score ?? 20),
      Number(p.closeness ?? 20),
      Number(p.favorability ?? 0),
      Number(p.interest ?? 40),
      Number(p.fraud_risk ?? 0),
      Number(p.authenticity_consistency ?? 75),
      String(p.trend || "유지"),
      emoText,
      String(p.evidence_summary || "-"),
      String(p.updated_at || p.created_at || ""),
    ];
  });

  const values = [headers, ...rows];
  await callSheetsTool(
    "sheets_update_range",
    {
      spreadsheetId: resolved.spreadsheetId,
      range: `시트1!A1:O${Math.max(2, values.length)}`,
      values,
      preferOAuth: true,
    },
    callOptions
  );

  return {
    success: true,
    spreadsheetId: resolved.spreadsheetId,
    spreadsheetUrl: resolved.spreadsheetUrl,
    syncedCount: profiles.length,
  };
}
