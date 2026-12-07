import {
  extractCleanString,
  parseMcpToolResultJson,
} from "@/lib/commands/command-helpers";

/**
 * ⚡ 파투(FileToSheet) 코파일럿 컨텍스트 조회 · 행 매칭 DTO · 시트 쓰기 브리지
 */

export const FTS_INTERNAL_ENDPOINTS = [
  process.env.FILETOSHEET_INTERNAL_URL,
  "http://127.0.0.1:4000",
  "http://127.0.0.1:4005",
  "http://127.0.0.1:3005",
  "http://127.0.0.1:3003",
  "http://127.0.0.1:4007",
  "https://file2sheet.cloud",
  "https://tunneling-service.onrender.com/t/mcp-server-fxkud1/p/FileToSheet",
].filter(Boolean) as string[];

// 최근 성공한 파투 엔드포인트 캐시 (매 요청 로컬/외부 탐색 지연 제거)
let lastWorkingFtsEndpoint: string | null = null;

function getOrderedFtsEndpoints(): string[] {
  if (!lastWorkingFtsEndpoint) return FTS_INTERNAL_ENDPOINTS;
  return [
    lastWorkingFtsEndpoint,
    ...FTS_INTERNAL_ENDPOINTS.filter((ep) => ep !== lastWorkingFtsEndpoint),
  ];
}

function getEndpointTimeoutMs(baseUrl: string, defaultRemoteMs: number): number {
  if (baseUrl.startsWith("http://127.0.0.1") || baseUrl.startsWith("http://localhost")) {
    // 로컬 포트는 미기동 시 ECONNREFUSED로 즉시 실패하므로, 대용량 프로젝트(1~2MB) 응답을 수용하도록 8초 허용
    return 8000;
  }
  return defaultRemoteMs;
}

// 사용자별 파투 컨텍스트 초고속 인메모리 캐시 (30초 TTL)
export interface FtsCopilotContextResult {
  success: boolean;
  projectId?: string;
  projectTitle?: string;
  projectsSummary: { projectId: string; projectName: string; category: string; sheetCount: number; totalRows: number }[];
  sheets: { id: string; name: string; projectId: string; projectName: string; headers: string[]; rowCount: number }[];
  sheetBundles: FtsSheetBundle[];
  sampleDataTexts: string[];
  contacts: { name: string; phone: string; company: string; sheetName: string; projectName?: string }[];
}

const FTS_CONTEXT_CACHE_TTL_MS = 60_000;
const ftsContextCache = new Map<string, { expiresAt: number; data: FtsCopilotContextResult }>();

function buildFtsCacheKey(params: { phoneNumber?: string; projectId?: string; token?: string }): string {
  const cleanPhone = String(params.phoneNumber || "").replace(/[^0-9]/g, "");
  const reqProjectId = String(params.projectId || "").trim();
  const reqToken = String(params.token || "").trim();
  return `${cleanPhone}::${reqProjectId}::${reqToken}`;
}

export function invalidateFtsCopilotCache(params?: { phoneNumber?: string; projectId?: string }): void {
  if (!params || (!params.phoneNumber && !params.projectId)) {
    ftsContextCache.clear();
    return;
  }
  const cleanPhone = String(params.phoneNumber || "").replace(/[^0-9]/g, "");
  const reqProjectId = String(params.projectId || "").trim();
  for (const key of ftsContextCache.keys()) {
    if ((cleanPhone && key.includes(cleanPhone)) || (reqProjectId && key.includes(reqProjectId))) {
      ftsContextCache.delete(key);
    }
  }
}

export interface FtsSheetBundle {
  projectId: string;
  projectName: string;
  projectCategory: string;
  sheetId: string;
  sheetName: string;
  headers: string[];
  rows: Record<string, any>[];
}

export interface FtsMatchedRowDto {
  projectId: string;
  projectName: string;
  sheetName: string;
  rowNumber: number;
  rawRowIndex: number;
  serialNumber: string;
  approvalStatus: string;
  primaryTitle: string;
  primarySubtitle: string;
  timestampText: string;
  amountText: string;
  phoneNumber: string;
  audioFileName: string;
  matchedFields: Array<{ key: string; value: string }>;
  rowJson: Record<string, any>;
  headers: string[];
}

export function buildMatchedRowDto(
  bundle: FtsSheetBundle,
  rowObj: Record<string, any>,
  rawRowIndex: number
): FtsMatchedRowDto {
  const keys = bundle.headers.length > 0
    ? bundle.headers
    : Object.keys(rowObj).filter((k) => !k.startsWith("_"));

  const findFirstByKeywords = (kwList: string[]): string => {
    for (const kw of kwList) {
      for (const k of keys) {
        if (k.includes(kw)) {
          const v = extractCleanString(rowObj, k);
          if (v && v !== "-") return v;
        }
      }
    }
    return "";
  };

  const serialNumber = findFirstByKeywords(["일련번호", "번호"]) || String(rawRowIndex + 1);
  const approvalStatus = extractCleanString(rowObj, "_approvalStatus").toUpperCase() || "PENDING";
  const timestampText = findFirstByKeywords([
    "일시",
    "일자",
    "날짜",
    "등록일",
    "수신일",
    "통화일",
    "거래일",
    "발행일",
    "주문일",
  ]);
  const amountText = findFirstByKeywords(["합계금액", "결제금액", "금액", "공급가액", "단가", "잔액"]);

  let phoneNumber = findFirstByKeywords(["전화번호", "휴대폰", "휴대전화", "연락처", "발신번호", "수신번호"]);
  if (!phoneNumber) {
    for (const k of keys) {
      const v = extractCleanString(rowObj, k);
      const m = v.match(/(01[016789][-\s]?\d{3,4}[-\s]?\d{4}|0\d{1,2}[-\s]?\d{3,4}[-\s]?\d{4}|1[568]\d{2}[-\s]?\d{4})/);
      if (m) {
        phoneNumber = m[1];
        break;
      }
    }
  }

  const audioFileName = findFirstByKeywords(["파일명"]).replace(/\s+/g, " ").trim();

  let primaryTitle = findFirstByKeywords([
    "할일제목",
    "메일제목",
    "회의제목",
    "포스트제목",
    "문서/질의제목",
    "제목",
    "상대방이름",
    "상대방",
    "채팅방/발신자",
    "발신자",
    "성함",
    "고객명",
    "고객/가맹점명",
    "상호",
    "기업명",
    "회사명",
    "이름",
    "품목",
  ]);

  let primarySubtitle = findFirstByKeywords([
    "요약내용",
    "본문요약",
    "AI요약",
    "핵심요약",
    "법률검토요약",
    "메시지내용",
    "거래내용",
    "품목내역",
    "견적내용",
    "발송할문자내용",
    "발송문구",
    "자동회신내용",
    "주요결정사항",
    "상세정보",
    "품목",
    "메모",
    "비고",
  ]);

  if (!primaryTitle) {
    for (const k of keys) {
      if (k === "일련번호" || k.includes("일시") || k.includes("일자")) continue;
      const v = extractCleanString(rowObj, k);
      if (v && v !== "-") {
        primaryTitle = v;
        break;
      }
    }
  }
  if (!primaryTitle) primaryTitle = `${bundle.sheetName} #${rawRowIndex + 1}`;

  if (primarySubtitle === primaryTitle) {
    primarySubtitle = "";
  }
  if (!primarySubtitle) {
    for (const k of keys) {
      if (k === "일련번호" || k.includes("일시") || k.includes("일자")) continue;
      const v = extractCleanString(rowObj, k);
      if (v && v !== "-" && v !== primaryTitle && v !== amountText) {
        primarySubtitle = `${k}: ${v}`;
        break;
      }
    }
  }

  const matchedFields: Array<{ key: string; value: string }> = [];
  for (const k of keys) {
    if (k.startsWith("_") || k === "일련번호") continue;
    const v = extractCleanString(rowObj, k);
    if (!v || v === "-") continue;
    if (v === primaryTitle || v === primarySubtitle || v === timestampText || v === amountText) continue;
    matchedFields.push({
      key: k,
      value: v.length > 60 ? v.slice(0, 58) + "…" : v,
    });
    if (matchedFields.length >= 5) break;
  }

  const cleanRowJson: Record<string, any> = {};
  for (const [k, v] of Object.entries(rowObj)) {
    cleanRowJson[k] = v;
  }
  cleanRowJson._rawRowIndex = rawRowIndex;

  return {
    projectId: bundle.projectId,
    projectName: bundle.projectName,
    sheetName: bundle.sheetName,
    rowNumber: rawRowIndex + 1,
    rawRowIndex,
    serialNumber,
    approvalStatus,
    primaryTitle: primaryTitle.length > 90 ? primaryTitle.slice(0, 88) + "…" : primaryTitle,
    primarySubtitle: primarySubtitle.length > 180 ? primarySubtitle.slice(0, 178) + "…" : primarySubtitle,
    timestampText,
    amountText,
    phoneNumber,
    audioFileName,
    matchedFields,
    rowJson: cleanRowJson,
    headers: keys,
  };
}

/**
 * 파투(FileToSheet) 내 사용자의 모든 프로젝트(user_projects)와 하위 모든 시트를 조회합니다.
 * - 30초 TTL 인메모리 캐시 및 로컬 엔드포인트 우선 탐색으로 응답 지연 최소화
 */
export async function fetchFtsCopilotContext(params: {
  phoneNumber?: string;
  projectId?: string;
  token?: string;
  bypassCache?: boolean;
}): Promise<FtsCopilotContextResult> {
  const empty: FtsCopilotContextResult = {
    success: false,
    projectsSummary: [],
    sheets: [],
    sheetBundles: [],
    sampleDataTexts: [],
    contacts: [],
  };
  if (!params.phoneNumber && !params.projectId && !params.token) return empty;

  const cacheKey = buildFtsCacheKey(params);
  if (!params.bypassCache) {
    const cached = ftsContextCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.data;
    }
  }

  const saveCache = (result: FtsCopilotContextResult): FtsCopilotContextResult => {
    if (result.success) {
      if (ftsContextCache.size > 50) {
        const oldestKey = ftsContextCache.keys().next().value;
        if (oldestKey) ftsContextCache.delete(oldestKey);
      }
      ftsContextCache.set(cacheKey, {
        expiresAt: Date.now() + FTS_CONTEXT_CACHE_TTL_MS,
        data: result,
      });
    }
    return result;
  };

  const cleanPhone = String(params.phoneNumber || "").replace(/[^0-9]/g, "");
  const reqProjectId = String(params.projectId || "").trim();
  const orderedEndpoints = getOrderedFtsEndpoints();

  if (cleanPhone || reqProjectId) {
    for (const baseUrl of orderedEndpoints) {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), getEndpointTimeoutMs(baseUrl, 5000));
        const queryFilters: Record<string, string> = {};
        if (reqProjectId.length > 0) {
          queryFilters.id = reqProjectId;
        } else if (cleanPhone.length >= 9) {
          queryFilters.phone_number = cleanPhone;
        }
        const mcpReq = {
          tool: "user_data_query",
          arguments: {
            tableName: "user_projects",
            ...(Object.keys(queryFilters).length > 0 ? { filters: queryFilters } : {}),
            limit: 100,
          },
        };
        const res = await fetch(`${baseUrl}/__user_data_proxy`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(mcpReq),
          signal: controller.signal,
          cache: "no-store",
        });
        clearTimeout(timer);
        if (!res.ok) continue;

        const rawStr = await res.text();
        const dataJson = parseMcpToolResultJson(rawStr);
        const rowsArr = dataJson?.rows;
        if (!Array.isArray(rowsArr)) continue;

        const matchedProjects = rowsArr.filter((pObj: any) => {
          if (!pObj || typeof pObj !== "object") return false;
          if (pObj.deleted_at) return false;
          const cat = String(pObj.category || "").trim();
          if (cat === "trash_project") return false;
          const rowPhone = String(pObj.phone_number || "").replace(/[^0-9]/g, "");
          const rowId = String(pObj.id ?? "").trim();
          return (
            (cleanPhone.length >= 9 && rowPhone === cleanPhone) ||
            (reqProjectId.length > 0 && rowId === reqProjectId)
          );
        });

        if (matchedProjects.length === 0) continue;

        matchedProjects.sort((a: any, b: any) => {
          const aInbox = a.category === "sheetbot_inbox" || a.project_name === "시트봇 연동 장부" ? 1 : 0;
          const bInbox = b.category === "sheetbot_inbox" || b.project_name === "시트봇 연동 장부" ? 1 : 0;
          if (aInbox !== bInbox) return bInbox - aInbox;
          return (Number(a.id) || 0) - (Number(b.id) || 0);
        });

        const projectsSummary: { projectId: string; projectName: string; category: string; sheetCount: number; totalRows: number }[] = [];
        const sheets: { id: string; name: string; projectId: string; projectName: string; headers: string[]; rowCount: number }[] = [];
        const sheetBundles: FtsSheetBundle[] = [];
        const sampleDataTexts: string[] = [];
        const contacts: { name: string; phone: string; company: string; sheetName: string; projectName?: string }[] = [];

        for (const pObj of matchedProjects) {
          const pId = String(pObj.id ?? "").trim();
          const pName = String(pObj.project_name || `프로젝트 #${pId}`).trim();
          const pCat = String(pObj.category || "일반").trim();

          let sheetsArr: any[] = [];
          try {
            const parsed = typeof pObj.sheets_data === "string" ? JSON.parse(pObj.sheets_data || "[]") : pObj.sheets_data;
            if (Array.isArray(parsed)) sheetsArr = parsed;
          } catch {
            sheetsArr = [];
          }

          let pTotalRows = 0;
          let pSheetCount = 0;

          for (const sObj of sheetsArr) {
            if (!sObj || typeof sObj !== "object") continue;
            const sName = String(sObj.name || "").trim();
            if (!sName) continue;
            const sId = String(sObj.id || sName).trim();
            const sRows: Record<string, any>[] = Array.isArray(sObj.rows) ? sObj.rows : [];
            let headers: string[] = Array.isArray(sObj.headers)
              ? sObj.headers
                  .map((h: any) => String(h ?? "").trim())
                  .filter((h: string) => h && h.toLowerCase() !== "null" && !h.startsWith("_"))
              : [];

            if (headers.length === 0 && sRows.length > 0 && typeof sRows[0] === "object") {
              headers = Object.keys(sRows[0]).filter((k) => k && !k.startsWith("_"));
            }

            pTotalRows += sRows.length;
            pSheetCount++;

            sheets.push({
              id: sId,
              name: sName,
              projectId: pId,
              projectName: pName,
              headers,
              rowCount: sRows.length,
            });

            sheetBundles.push({
              projectId: pId,
              projectName: pName,
              projectCategory: pCat,
              sheetId: sId,
              sheetName: sName,
              headers,
              rows: sRows,
            });

            for (const r of sRows) {
              if (!r || typeof r !== "object") continue;
              const nameVal =
                extractCleanString(r, "성함") ||
                extractCleanString(r, "이름") ||
                extractCleanString(r, "고객명") ||
                extractCleanString(r, "상대방이름") ||
                extractCleanString(r, "상대방") ||
                extractCleanString(r, "연락처이름");
              const phoneVal =
                extractCleanString(r, "휴대폰") ||
                extractCleanString(r, "휴대전화") ||
                extractCleanString(r, "전화번호") ||
                extractCleanString(r, "연락처") ||
                extractCleanString(r, "발신번호");
              const compVal =
                extractCleanString(r, "회사명") ||
                extractCleanString(r, "회사/상호") ||
                extractCleanString(r, "상호") ||
                extractCleanString(r, "기업명");
              if ((nameVal || compVal) && phoneVal && phoneVal !== "-") {
                contacts.push({
                  name: nameVal || compVal,
                  phone: phoneVal,
                  company: compVal,
                  sheetName: sName,
                  projectName: pName,
                });
              }
            }

            if (sRows.length > 0) {
              const recentSlice = sRows.slice(-40);
              const headerLine = headers.join(" | ");
              const rowLines = recentSlice.map((r, idx) => {
                const vals = headers.map((h) => extractCleanString(r, h) || "-");
                return `[#${sRows.length - recentSlice.length + idx + 1}] ${vals.join(" | ")}`;
              });
              sampleDataTexts.push(
                `[파투 프로젝트: ${pName} > 시트: ${sName} (총 ${sRows.length}건)]\n컬럼: ${headerLine}\n${rowLines.join("\n")}`
              );
            }
          }

          projectsSummary.push({
            projectId: pId,
            projectName: pName,
            category: pCat,
            sheetCount: pSheetCount,
            totalRows: pTotalRows,
          });
        }

        const primaryProj = matchedProjects[0];
        lastWorkingFtsEndpoint = baseUrl;
        return saveCache({
          success: true,
          projectId: String(primaryProj.id ?? ""),
          projectTitle: String(primaryProj.project_name || "시트봇 연동 장부"),
          projectsSummary,
          sheets,
          sheetBundles,
          sampleDataTexts,
          contacts,
        });
      } catch {
        // try next endpoint
      }
    }
  }

  const qs = new URLSearchParams();
  if (params.phoneNumber) qs.set("phoneNumber", params.phoneNumber);
  if (params.projectId) qs.set("projectId", params.projectId);
  if (params.token) qs.set("token", params.token);

  for (const baseUrl of orderedEndpoints) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), getEndpointTimeoutMs(baseUrl, 4500));
      const res = await fetch(`${baseUrl}/api/inbox/copilot?${qs.toString()}`, {
        method: "GET",
        headers: {
          ...(params.phoneNumber ? { "x-user-phone": params.phoneNumber } : {}),
          ...(params.projectId ? { "x-fts-project-id": params.projectId } : {}),
        },
        signal: controller.signal,
        cache: "no-store",
      });
      clearTimeout(timer);
      if (!res.ok) continue;
      const data = await res.json();
      if (data && data.success) {
        const pId = String(data.projectId || params.projectId || "");
        const pTitle = String(data.projectTitle || "시트봇 연동 장부");
        const rawSheets = Array.isArray(data.sheets) ? data.sheets : [];
        lastWorkingFtsEndpoint = baseUrl;
        return saveCache({
          success: true,
          projectId: pId,
          projectTitle: pTitle,
          projectsSummary: [
            {
              projectId: pId,
              projectName: pTitle,
              category: "sheetbot_inbox",
              sheetCount: rawSheets.length,
              totalRows: rawSheets.reduce((acc: number, s: any) => acc + (Number(s.rowCount) || 0), 0),
            },
          ],
          sheets: rawSheets.map((s: any) => ({
            id: String(s.id || s.name || ""),
            name: String(s.name || ""),
            projectId: pId,
            projectName: pTitle,
            headers: Array.isArray(s.headers) ? s.headers : [],
            rowCount: Number(s.rowCount) || 0,
          })),
          sheetBundles: [],
          sampleDataTexts: Array.isArray(data.sampleDataTexts) ? data.sampleDataTexts : [],
          contacts: Array.isArray(data.contacts) ? data.contacts : [],
        });
      }
    } catch {
      // try next endpoint
    }
  }
  return empty;
}

export async function executeFtsCopilotWrite(payload: {
  phoneNumber?: string;
  projectId?: string;
  token?: string;
  operation: "ADD_ROW" | "UPDATE_ROW";
  sheetName: string;
  rowValues?: Record<string, any>;
  filterKeyword?: string;
  updates?: Record<string, any>;
}): Promise<any> {
  for (const baseUrl of getOrderedFtsEndpoints()) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), getEndpointTimeoutMs(baseUrl, 5500));
      const res = await fetch(`${baseUrl}/api/inbox/copilot`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (!res.ok) continue;
      const data = await res.json();
      if (data && data.success) {
        lastWorkingFtsEndpoint = baseUrl;
        invalidateFtsCopilotCache({
          phoneNumber: payload.phoneNumber,
          projectId: payload.projectId,
        });
        return data;
      }
    } catch {
      // try next endpoint
    }
  }
  return { success: false };
}
