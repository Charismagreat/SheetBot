export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { getCurrentUserEmail, getWorkspaceCallOptionsForEmail } from "@/lib/auth";
import { resolveUserSpreadsheet } from "@/lib/sheet-binding-helper";
import { callSheetsTool, queryTable } from "@/lib/egdesk-helpers";
import { resolveUserFtsPhoneNumber } from "@/lib/task-hub-helper";
import { buildInCallTacticalCoach } from "@/lib/relationship-copilot-suite";
import { checkVipAccess } from "@/lib/token-wallet";

const FTS_INTERNAL_ENDPOINTS = [
  process.env.FILETOSHEET_INTERNAL_URL,
  "https://file2sheet.cloud",
  "https://tunneling-service.onrender.com/t/mcp-server-fxkud1/p/FileToSheet",
  "http://127.0.0.1:3003",
  "http://127.0.0.1:4007",
  "http://127.0.0.1:3005",
].filter(Boolean) as string[];

interface CallSummaryCacheEntry {
  timestamp: number;
  data: any;
}

// 15초 단기 인메모리 캐시 (동일 번호 연속 요청 시 0초 즉각 반환)
const summaryCache = new Map<string, CallSummaryCacheEntry>();
const CACHE_TTL_MS = 15_000;

/**
 * 전화번호 문자열 정규화 (하이픈 제거 및 끝 8자리 추출용)
 */
function normalizePhoneNumber(raw: string): { clean: string; last8: string; formatted: string } {
  const digits = raw.replace(/\D/g, "");
  let clean = digits;
  if (clean.startsWith("82")) {
    clean = "0" + clean.slice(2);
  }
  const last8 = clean.slice(-8);

  let formatted = raw.trim();
  if (clean.length === 11 && clean.startsWith("010")) {
    formatted = `${clean.slice(0, 3)}-${clean.slice(3, 7)}-${clean.slice(7)}`;
  } else if (clean.length === 10 && clean.startsWith("02")) {
    formatted = `${clean.slice(0, 2)}-${clean.slice(2, 6)}-${clean.slice(6)}`;
  } else if (clean.length === 10) {
    formatted = `${clean.slice(0, 3)}-${clean.slice(3, 6)}-${clean.slice(6)}`;
  }

  return { clean, last8, formatted };
}

/**
 * 시트 행에서 전화번호 매칭 여부 검사
 */
function isPhoneMatch(cellValue: string | undefined, cleanPhone: string, last8: string): boolean {
  if (!cellValue) return false;
  const cellDigits = cellValue.replace(/\D/g, "");
  if (!cellDigits) return false;
  if (cellDigits === cleanPhone) return true;
  if (last8.length === 8 && cellDigits.endsWith(last8)) return true;
  return false;
}

/**
 * GET/POST /api/user/calls/summary
 * 수신 전화 번호(callerPhone) 기반으로 구글 시트에서 고객 프로필, 직전 통화 AI 요약, 특이사항을 초고속 조회
 */
export async function GET(req: NextRequest) {
  return handleCallSummary(req);
}

export async function POST(req: NextRequest) {
  return handleCallSummary(req);
}

async function handleCallSummary(req: NextRequest) {
  try {
    const url = new URL(req.url);
    let callerPhone = url.searchParams.get("phone") || url.searchParams.get("callerPhone");
    let userEmail = url.searchParams.get("email") || url.searchParams.get("userEmail");

    if (req.method === "POST") {
      const body = await req.json().catch(() => ({}));
      if (!callerPhone && body.callerPhone) callerPhone = body.callerPhone;
      if (!callerPhone && body.phone) callerPhone = body.phone;
      if (!userEmail && body.userEmail) userEmail = body.userEmail;
    }

    const sessionEmail = await getCurrentUserEmail(req).catch(() => null);
    const headerEmail = req.headers.get("x-sheetbot-user-email");
    // 🛡️ 세션 이메일 1순위 고정 (로그인 세션이 있을 때 바디/쿼리의 임의 이메일 덮어쓰기 차단)
    const resolvedEmail = sessionEmail
      ? sessionEmail.toLowerCase().trim()
      : (userEmail && userEmail.includes("@")
          ? userEmail.toLowerCase().trim()
          : (headerEmail && headerEmail.includes("@") ? headerEmail.toLowerCase().trim() : ""));

    if (!resolvedEmail) {
      return NextResponse.json({ success: false, error: "사용자 이메일 인증이 필요합니다." }, { status: 401 });
    }
    if (!callerPhone) {
      return NextResponse.json({ success: false, error: "전화번호가 누락되었습니다." }, { status: 400 });
    }

    const { clean: cleanPhone, last8, formatted: formattedPhone } = normalizePhoneNumber(callerPhone);
    const cacheKey = `${resolvedEmail}_${cleanPhone}`;
    const now = Date.now();

    // 15초 인메모리 캐시 확인
    const cached = summaryCache.get(cacheKey);
    if (cached && now - cached.timestamp < CACHE_TTL_MS) {
      return NextResponse.json(cached.data, {
        headers: { "Cache-Control": "no-store, no-cache, must-revalidate" },
      });
    }

    let customerName = "";
    let companyName = "";
    let positionName = "";
    let customerMemo = "";
    let lastCallTime = "";
    let lastCallSummary = "";
    let actionItems = "";
    let lastMissedCallTime = "";
    let isFoundInSheet = false;

    // 0. [FILE_TO_SHEET] 파투(user_projects) 전 시트 통합 스캔 (통화녹음대장, 통합할일대장, 명함관리, 문자/카톡/이메일 등)
    try {
      const ftsOwnerPhone = await resolveUserFtsPhoneNumber(resolvedEmail).catch(() => null);
      if (ftsOwnerPhone) {
        const cleanOwner = ftsOwnerPhone.replace(/\D/g, "");
        for (const baseUrl of FTS_INTERNAL_ENDPOINTS) {
          try {
            const res = await fetch(`${baseUrl.replace(/\/+$/, "")}/__user_data_proxy`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                tool: "user_data_query",
                args: {
                  tableName: "user_projects",
                  filters: { owner_phone_number: cleanOwner },
                  limit: 30,
                },
              }),
              signal: AbortSignal.timeout(4500),
            });
            if (!res.ok) continue;
            const rawText = await res.text();
            const outer = JSON.parse(rawText);
            const contentArr = outer?.result?.content;
            const parsed = Array.isArray(contentArr) && contentArr[0]?.text
              ? JSON.parse(contentArr[0].text)
              : (outer?.result || outer);
            const projectRows: any[] = parsed?.rows || [];
            if (projectRows.length === 0) continue;

            const recentActivities: string[] = [];
            const ftsPendingTasks: string[] = [];

            for (const pRow of projectRows) {
              if (pRow.deleted_at) continue;
              let sheets: any[] = [];
              try {
                sheets = typeof pRow.sheets_json === "string" ? JSON.parse(pRow.sheets_json) : (pRow.sheets_json || []);
              } catch {
                sheets = [];
              }
              for (const sheet of sheets) {
                const sName = String(sheet?.name || "");
                const sRows: any[] = Array.isArray(sheet?.rows) ? sheet.rows : [];
                for (let idx = sRows.length - 1; idx >= 0; idx--) {
                  const r = sRows[idx];
                  if (!r || typeof r !== "object") continue;
                  const vals = Object.entries(r)
                    .filter(([k]) => !k.startsWith("_"))
                    .map(([k, v]) => ({ k, v: String(v ?? "").trim() }));
                  const matchedPhone = vals.some(({ v }) => isPhoneMatch(v, cleanPhone, last8));
                  const matchedName = Boolean(
                    customerName && customerName.length >= 2 && vals.some(({ v }) => v.includes(customerName))
                  );
                  if (!matchedPhone && !matchedName) continue;

                  isFoundInSheet = true;
                  const findVal = (kws: string[]) => {
                    for (const kw of kws) {
                      const hit = vals.find(({ k, v }) => k.includes(kw) && v && v !== "-");
                      if (hit) return hit.v;
                    }
                    return "";
                  };

                  if (sName.includes("명함") || sName.includes("연락처")) {
                    if (!customerName) customerName = findVal(["성함", "이름", "담당자", "고객명"]);
                    if (!companyName) companyName = findVal(["회사", "상호", "소속", "거래처"]);
                    if (!positionName) positionName = findVal(["직함", "직책", "부서"]);
                  } else if (sName.includes("통화녹음")) {
                    const callerField = findVal(["상대방", "발신자", "고객"]);
                    if (!customerName && callerField) {
                      customerName = callerField.replace(/\([^)]*\)/g, "").trim();
                    }
                    if (!lastCallSummary) {
                      lastCallTime = findVal(["통화 일시", "일시", "날짜"]);
                      lastCallSummary = findVal(["요약", "핵심 요약", "내용"]);
                      const act = findVal(["후속 할 일", "후속조치"]);
                      if (act && !actionItems) actionItems = act;
                    }
                  } else if (sName.includes("할일")) {
                    const done = findVal(["완료"]).toUpperCase();
                    if (done !== "TRUE" && done !== "완료" && done !== "DONE" && ftsPendingTasks.length < 3) {
                      const taskTitle = findVal(["할 일 내용", "할일", "내용", "제목"]);
                      const due = findVal(["마감 기한", "기한"]);
                      if (taskTitle) {
                        ftsPendingTasks.push(`📌 ${taskTitle}${due ? ` (${due})` : ""}`);
                      }
                    }
                  } else if (recentActivities.length < 3) {
                    const msg = findVal(["내용", "요약", "제목", "품목"]);
                    const dt = findVal(["일시", "날짜", "일자"]).slice(5, 16);
                    if (msg) {
                      recentActivities.push(`• [${sName}${dt ? ` ${dt}` : ""}] ${msg.slice(0, 65)}`);
                    }
                  }
                }
              }
            }

            if (ftsPendingTasks.length > 0) {
              actionItems = ftsPendingTasks.join("\n");
            }
            if (recentActivities.length > 0 && !customerMemo) {
              customerMemo = recentActivities.join("\n");
            }
            break;
          } catch {
            // 다음 엔드포인트 폴백
          }
        }
      }
    } catch (ftsErr: any) {
      console.warn("[CallSummary] FTS lookup warning:", ftsErr?.message);
    }

    // 1. [CONTACTS] 스마트폰 연락처 대장 시트 조회
    const callOptions = await getWorkspaceCallOptionsForEmail(resolvedEmail);
    try {
      const resolvedContacts = await resolveUserSpreadsheet({
        userEmail: resolvedEmail,
        sheetType: "CONTACTS",
        defaultTitle: "[SheetBot] 스마트폰 연락처 대장",
        preferOAuth: true, callOptions,
      });

      if (resolvedContacts?.spreadsheetId) {
        const rangeRes = await callSheetsTool("sheets_get_range", {
          spreadsheetId: resolvedContacts.spreadsheetId,
          range: "시트1!A1:K100",
          preferOAuth: true,
        }, callOptions).catch(() => null);

        const rows: string[][] = rangeRes?.values || [];
        if (rows.length > 1) {
          // 헤더: ["ID", "이름"(1), "휴대전화"(2), "추가 번호"(3), "이메일"(4), "회사/상호"(5), "직함/부서"(6), "메모"(7), "주소"(8), ...]
          for (let i = 1; i < rows.length; i++) {
            const row = rows[i];
            const p1 = row[2];
            const p2 = row[3];
            if (isPhoneMatch(p1, cleanPhone, last8) || isPhoneMatch(p2, cleanPhone, last8)) {
              customerName = row[1] || "";
              companyName = row[5] || "";
              positionName = row[6] || "";
              customerMemo = row[7] || "";
              isFoundInSheet = true;
              break;
            }
          }
        }
      }
    } catch (e: any) {
      console.warn("[CallSummary] Contacts sheet lookup warning:", e?.message);
    }

    // 2. [BUSINESS_CARD] 스마트 명함 관리 대장 시트 조회 (연락처에 없거나 회사/직책 보강용)
    if (!customerName || !companyName) {
      try {
        const resolvedCard = await resolveUserSpreadsheet({
          userEmail: resolvedEmail,
          sheetType: "BUSINESS_CARD",
          defaultTitle: "[SheetBot] 스마트 명함 관리 대장",
          preferOAuth: true, callOptions,
        });

        if (resolvedCard?.spreadsheetId) {
          const rangeRes = await callSheetsTool("sheets_get_range", {
            spreadsheetId: resolvedCard.spreadsheetId,
            range: "시트1!A1:K100",
            preferOAuth: true,
          }, callOptions).catch(() => null);

          const rows: string[][] = rangeRes?.values || [];
          if (rows.length > 1) {
            // 헤더: ["등록 일시"(0), "성함"(1), "직함/직책"(2), "회사명"(3), "휴대폰"(4), "이메일"(5), "유선전화"(6), ..., "상세정보"(8)]
            for (let i = 1; i < rows.length; i++) {
              const row = rows[i];
              const phone1 = row[4];
              const phone2 = row[6];
              if (isPhoneMatch(phone1, cleanPhone, last8) || isPhoneMatch(phone2, cleanPhone, last8)) {
                if (!customerName) customerName = row[1] || "";
                if (!positionName) positionName = row[2] || "";
                if (!companyName) companyName = row[3] || "";
                if (!customerMemo) customerMemo = row[8] || "";
                isFoundInSheet = true;
                break;
              }
            }
          }
        }
      } catch (e: any) {
        console.warn("[CallSummary] Business card sheet lookup warning:", e?.message);
      }
    }

    // 3. [RECORDING] 통화 녹음 대장 시트 조회 (직전 통화 AI 3줄 요약 및 후속 할 일)
    try {
      const resolvedRec = await resolveUserSpreadsheet({
        userEmail: resolvedEmail,
        sheetType: "RECORDING",
        defaultTitle: "[SheetBot] 통화 녹음 대장",
        preferOAuth: true, callOptions,
      });

      if (resolvedRec?.spreadsheetId) {
        const rangeRes = await callSheetsTool("sheets_get_range", {
          spreadsheetId: resolvedRec.spreadsheetId,
          range: "시트1!A1:H100",
          preferOAuth: true,
        }, callOptions).catch(() => null);

        const rows: string[][] = rangeRes?.values || [];
        if (rows.length > 1) {
          // 헤더: ["통화 일시"(0), "상대방"(1), "파일명"(2), "파일 크기"(3), "AI 3줄 핵심 요약"(4), "후속 할 일"(5), ...]
          // 최신 통화부터 찾기 위해 아래(끝)에서부터 역순 탐색
          for (let i = rows.length - 1; i >= 1; i--) {
            const row = rows[i];
            const callerCell = row[1] || "";
            const fileCell = row[2] || "";

            const isMatchByPhone = isPhoneMatch(callerCell, cleanPhone, last8) || isPhoneMatch(fileCell, cleanPhone, last8);
            const isMatchByName = Boolean(customerName && (callerCell.includes(customerName) || fileCell.includes(customerName)));

            if (isMatchByPhone || isMatchByName) {
              lastCallTime = row[0] || "";
              lastCallSummary = row[4] || "";
              actionItems = row[5] || "";
              if (!customerName && callerCell) {
                // "홍길동 (010-1234-5678)" 형식에서 이름만 추출
                const nameMatch = callerCell.match(/^([^(]+)/);
                if (nameMatch) customerName = nameMatch[1].trim();
              }
              isFoundInSheet = true;
              break;
            }
          }
        }
      }
    } catch (e: any) {
      console.warn("[CallSummary] Recording sheet lookup warning:", e?.message);
    }

    // 4. [MISSED_CALL] 최근 부재중 전화 이력 확인
    try {
      const resolvedMissed = await resolveUserSpreadsheet({
        userEmail: resolvedEmail,
        sheetType: "MISSED_CALL",
        defaultTitle: "[SheetBot] 부재중 전화 대장",
        preferOAuth: true, callOptions,
      });

      if (resolvedMissed?.spreadsheetId) {
        const rangeRes = await callSheetsTool("sheets_get_range", {
          spreadsheetId: resolvedMissed.spreadsheetId,
          range: "시트1!A1:F50",
          preferOAuth: true,
        }, callOptions).catch(() => null);

        const rows: string[][] = rangeRes?.values || [];
        if (rows.length > 1) {
          // 헤더: ["부재중 일시"(0), "발신 번호"(1), "연락처 이름"(2), ...]
          for (let i = rows.length - 1; i >= 1; i--) {
            const row = rows[i];
            if (isPhoneMatch(row[1], cleanPhone, last8)) {
              lastMissedCallTime = row[0] || "";
              if (!customerName && row[2]) customerName = row[2];
              isFoundInSheet = true;
              break;
            }
          }
        }
      }
    } catch (e: any) {
      console.warn("[CallSummary] Missed call sheet lookup warning:", e?.message);
    }

    // 5. [TASK_HUB] sheetbot_tasks에서 해당 고객의 미완료 할 일(Action Items) 실시간 조회
    let pendingTasks: any[] = [];
    try {
      const taskRes = await queryTable("sheetbot_tasks", {
        filters: {
          user_email: resolvedEmail,
          status: "PENDING",
        },
        limit: 30,
        orderBy: "id",
        orderDirection: "DESC",
      }).catch(() => ({ rows: [] }));

      const allPending = (taskRes.rows || []).filter((t: any) => !t.deleted_at);
      pendingTasks = allPending.filter((t: any) => {
        const phone = (t.contact_phone || t.contact_name || "").replace(/\D/g, "");
        if (phone && (phone.includes(cleanPhone) || cleanPhone.includes(phone) || (last8.length === 8 && phone.endsWith(last8)))) {
          return true;
        }
        if (customerName && t.contact_name && t.contact_name.includes(customerName)) {
          return true;
        }
        return false;
      });

      // 만약 시트에 기록된 actionItems가 비어있거나 구버전이라면, 최신 Task Hub의 할 일 목록으로 강화
      if (pendingTasks.length > 0) {
        const taskSummaries = pendingTasks.map((t: any) => {
          const badge = t.badge_text ? `[${t.badge_text}] ` : "";
          const due = t.due_date ? ` (${t.due_date})` : "";
          return `📌 ${badge}${t.title}${due}`;
        });
        actionItems = taskSummaries.join("\n");
      }
    } catch (taskErr: any) {
      console.warn("[CallSummary] Task Hub lookup warning:", taskErr.message);
    }

    // 6. [RELATIONSHIP_COPILOT] 상대방 관계 인텔리전스 프로필 및 대기 검증 체크리스트 조회 — 👑 VIP 전용
    let relationshipProfile: any = null;
    try {
      const vipCheck = await checkVipAccess(resolvedEmail).catch(() => ({ allowed: false }));
      if (!vipCheck.allowed) {
        relationshipProfile = null;
      } else {
        const [relProfileRes, relVerifyRes] = await Promise.all([
          queryTable("sheetbot_contact_profiles", {
            filters: { user_email: resolvedEmail, contact_key: cleanPhone },
            orderBy: "id",
            orderDirection: "DESC",
            limit: 1,
          }).catch(() => ({ rows: [] })),
          queryTable("sheetbot_contact_verifications", {
            filters: { user_email: resolvedEmail, contact_key: cleanPhone, status: "PENDING" },
            orderBy: "id",
            orderDirection: "DESC",
            limit: 5,
          }).catch(() => ({ rows: [] })),
        ]);

        const relRow = (relProfileRes.rows || []).find((r: any) => !r.deleted_at);
        const pendingVerifies = (relVerifyRes.rows || []).filter((r: any) => !r.deleted_at);

        if (relRow) {
          let labels: string[] = [];
          try {
            labels = JSON.parse(String(relRow.multi_labels_json || "[]"));
          } catch {
            labels = [];
          }
          const tacticalCoach = buildInCallTacticalCoach({
            labels,
            riskGrade: relRow.risk_grade || "보통",
            riskScore: Number(relRow.final_risk_score ?? 20),
            trustScore: Number(relRow.final_trust_score ?? 50),
            favorability: Number(relRow.favorability ?? 0),
            trend: relRow.trend || "유지",
            lastInteractionAt: relRow.last_interaction_at || relRow.updated_at,
            evidenceSummary: relRow.evidence_summary,
            pendingVerificationCount: pendingVerifies.length,
          });
          relationshipProfile = {
            contactKey: relRow.contact_key,
            labels,
            riskGrade: relRow.risk_grade || "보통",
            riskScore: Number(relRow.final_risk_score ?? 20),
            trustScore: Number(relRow.final_trust_score ?? 50),
            favorability: Number(relRow.favorability ?? 0),
            interest: Number(relRow.interest ?? 40),
            trend: relRow.trend || "유지",
            pendingVerificationCount: pendingVerifies.length,
            tacticalTip: tacticalCoach.tacticalTip,
            tacticalHeadline: tacticalCoach.headline,
          };
          isFoundInSheet = true;
        }
      }
    } catch (relErr: any) {
      console.warn("[CallSummary] Relationship profile lookup warning:", relErr?.message);
    }

    const responsePayload = {
      success: true,
      found: isFoundInSheet,
      phone: formattedPhone,
      cleanPhone,
      name: customerName.trim() || (isFoundInSheet ? "등록 고객" : "신규 연락처"),
      company: companyName.trim(),
      position: positionName.trim(),
      memo: customerMemo.trim(),
      lastCallTime: lastCallTime.trim(),
      lastCallSummary: lastCallSummary.trim(),
      actionItems: actionItems.trim(),
      pendingTasks: pendingTasks.map((t: any) => ({
        id: t.id,
        title: t.title,
        dueDate: t.due_date,
        priority: t.priority,
        badgeText: t.badge_text,
        sourceType: t.source_type,
      })),
      lastMissedCallTime: lastMissedCallTime.trim(),
      relationshipProfile,
      checkedAt: new Date().toISOString(),
    };

    // 캐시 저장
    summaryCache.set(cacheKey, { timestamp: now, data: responsePayload });

    return NextResponse.json(responsePayload);
  } catch (error: any) {
    console.error("[CallSummary] Internal error:", error);
    return NextResponse.json({ success: false, error: error.message || "서버 내부 오류가 발생했습니다." }, { status: 500 });
  }
}
