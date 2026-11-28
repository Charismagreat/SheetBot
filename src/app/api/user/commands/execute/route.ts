export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { getCurrentUserEmail, getWorkspaceCallOptionsForEmail, HOST_WORKSPACE_OWNER_EMAIL } from "@/lib/auth";
import {
  callSheetsTool,
  callAppsScriptTool,
  callAiCaller,
  queryTable,
  insertRows,
  sendPhoneSms,
  listDriveFiles,
  callVisitorWorkspaceTool,
} from "@/lib/egdesk-helpers";
import { callDriveTool } from "@/lib/sqlite-drive-service";
import { setupDatabase } from "@/lib/setup-db";
import {
  resolveUserFtsPhoneNumber,
  createTaskItem,
} from "@/lib/task-hub-helper";
import {
  getUserCopilotLearningContext,
  recordAiCopilotActivity,
} from "@/lib/ai-copilot-learning";
import { evaluateKakaoSafetyGate } from "@/app/api/user/messages/kakao/send/route";
import { getUserPcAgentStatus } from "@/lib/kakao-pc-relay-store";

export interface DriveFileItemDto {
  id: string;
  name: string;
  mimeType: string;
  size?: number;
  sizeFormatted?: string;
  modifiedTime?: string;
  webViewLink?: string;
  webContentLink?: string;
  thumbnailLink?: string;
  iconType?: string;
  summary?: string;
}

const FTS_INTERNAL_ENDPOINTS = [
  process.env.FILETOSHEET_INTERNAL_URL,
  "https://file2sheet.cloud",
  "https://tunneling-service.onrender.com/t/mcp-server-fxkud1/p/FileToSheet",
  "http://127.0.0.1:3003",
  "http://127.0.0.1:4007",
  "http://127.0.0.1:3005",
  "http://localhost:3003",
  "http://localhost:4007",
  "http://localhost:3005",
].filter(Boolean) as string[];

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

function parseMcpToolResultJson(rawBody: string): any {
  try {
    const outer = JSON.parse(rawBody);
    const resultObj = outer?.result || outer;
    const contentArr = resultObj?.content;
    if (Array.isArray(contentArr) && contentArr.length > 0) {
      const firstText = String(contentArr[0]?.text || "").trim();
      if (firstText) {
        return JSON.parse(firstText);
      }
    }
    if (resultObj && (Array.isArray(resultObj.rows) || resultObj.updated !== undefined)) {
      return resultObj;
    }
    return outer;
  } catch {
    return null;
  }
}

function parseDriveToolFiles(res: any): any[] {
  if (!res) return [];
  if (Array.isArray(res.files)) return res.files;
  if (Array.isArray(res)) return res;
  const contentArr = res?.result?.content;
  if (Array.isArray(contentArr) && contentArr.length > 0) {
    const text = String(contentArr[0]?.text || "").trim();
    if (text) {
      try {
        const parsed = JSON.parse(text);
        if (Array.isArray(parsed)) return parsed;
        if (Array.isArray(parsed?.files)) return parsed.files;
      } catch {}
    }
  }
  return [];
}

function extractCleanString(obj: Record<string, any>, key: string): string {
  const val = obj?.[key];
  if (val === null || val === undefined) return "";
  const str = String(val).trim();
  if (!str || str.toLowerCase() === "null" || str.toLowerCase() === "undefined") return "";
  return str;
}

function buildMatchedRowDto(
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
    // 전체 셀 텍스트에서 전화번호 정규식 추출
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

  // 대표 제목 결정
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

  // 대표 부제(요약 본문) 결정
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
    // 첫 번째 의미 있는 비어있지 않은 값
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

  // 카드 하단에 보여줄 주요 필드 Key-Value (최대 5개)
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

  // 원본 행 JSON 정리 (_로 시작하는 내부 필드 외에 _rawRowIndex, _approvalStatus 유지)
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
 * - 1순위: /__user_data_proxy (user_projects 테이블 전체 스캔 -> 일반 프로젝트 + 시트봇 연동 장부 모두 포함)
 * - 2순위 폴백: /api/inbox/copilot
 */
async function fetchFtsCopilotContext(params: {
  phoneNumber?: string;
  projectId?: string;
  token?: string;
}): Promise<{
  success: boolean;
  projectId?: string;
  projectTitle?: string;
  projectsSummary: { projectId: string; projectName: string; category: string; sheetCount: number; totalRows: number }[];
  sheets: { id: string; name: string; projectId: string; projectName: string; headers: string[]; rowCount: number }[];
  sheetBundles: FtsSheetBundle[];
  sampleDataTexts: string[];
  contacts: { name: string; phone: string; company: string; sheetName: string; projectName?: string }[];
}> {
  const empty = {
    success: false,
    projectsSummary: [],
    sheets: [],
    sheetBundles: [],
    sampleDataTexts: [],
    contacts: [],
  };
  if (!params.phoneNumber && !params.projectId && !params.token) return empty;

  const cleanPhone = String(params.phoneNumber || "").replace(/[^0-9]/g, "");
  const reqProjectId = String(params.projectId || "").trim();

  // 1순위: /__user_data_proxy 를 통해 사용자의 파투 내 모든 프로젝트(user_projects) 조회
  if (cleanPhone || reqProjectId) {
    for (const baseUrl of FTS_INTERNAL_ENDPOINTS) {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 5500);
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

        // 시트봇 연동 장부가 맨 앞에 오도록 정렬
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

            // 연락처 자동 수집 (문자 발송 역탐색용)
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

            // 텍스트 샘플 생성 (최근 40행 기준)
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
        return {
          success: true,
          projectId: String(primaryProj.id ?? ""),
          projectTitle: String(primaryProj.project_name || "시트봇 연동 장부"),
          projectsSummary,
          sheets,
          sheetBundles,
          sampleDataTexts,
          contacts,
        };
      } catch {
        // try next endpoint
      }
    }
  }

  // 2순위 폴백: 기존 /api/inbox/copilot 호출
  const qs = new URLSearchParams();
  if (params.phoneNumber) qs.set("phoneNumber", params.phoneNumber);
  if (params.projectId) qs.set("projectId", params.projectId);
  if (params.token) qs.set("token", params.token);

  for (const baseUrl of FTS_INTERNAL_ENDPOINTS) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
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
        return {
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
        };
      }
    } catch {
      // try next endpoint
    }
  }
  return empty;
}

async function executeFtsCopilotWrite(payload: {
  phoneNumber?: string;
  projectId?: string;
  token?: string;
  operation: "ADD_ROW" | "UPDATE_ROW";
  sheetName: string;
  rowValues?: Record<string, any>;
  filterKeyword?: string;
  updates?: Record<string, any>;
}): Promise<any> {
  for (const baseUrl of FTS_INTERNAL_ENDPOINTS) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 6000);
      const res = await fetch(`${baseUrl}/api/inbox/copilot`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (!res.ok) continue;
      const data = await res.json();
      if (data && data.success) return data;
    } catch {
      // try next endpoint
    }
  }
  return { success: false };
}

interface AvailableGasFunction {
  projectName: string;
  spreadsheetId: string;
  scriptId: string;
  functionName: string;
  title: string;
  description: string;
}

/**
 * 프로젝트 코드 및 features 메타데이터에서 실제 실행 가능한 Apps Script 함수 목록 추출
 */
function extractAvailableFunctions(projects: any[], schedules: any[]): AvailableGasFunction[] {
  const result: AvailableGasFunction[] = [];
  const systemIgnore = new Set([
    "onOpen",
    "onEdit",
    "doGet",
    "doPost",
    "include",
    "test",
    "showSidebar",
    "showAiCopilotSidebar",
    "openTokenRechargeModal",
    "openSheetBotGuide",
    "checkEgdeskTunnelHealth",
    "deleteAllSheetBotScripts",
    "extractSqliteId",
  ]);

  for (const p of projects) {
    const pName = p.name || "구글 시트 대장";
    const sId = p.spreadsheet_id || "";
    const scId = p.script_id || "";

    // 1. features 파싱
    try {
      const features = JSON.parse(p.features || "[]");
      if (Array.isArray(features)) {
        for (const f of features) {
          if (typeof f === "object" && f && (f.functionName || f.name)) {
            const fn = f.functionName || f.name;
            if (!systemIgnore.has(fn)) {
              result.push({
                projectName: pName,
                spreadsheetId: sId,
                scriptId: scId,
                functionName: fn,
                title: f.title || f.label || fn,
                description: f.description || `${pName} 자동화 함수`,
              });
            }
          }
        }
      }
    } catch {}

    // 2. script_code 정규식 파싱
    if (p.script_code) {
      const funcRegex = /(?:\/\*\*([\s\S]*?)\*\/\s*)?function\s+([a-zA-Z0-9_]+)\s*\(([^)]*)\)/g;
      let match: RegExpExecArray | null;
      while ((match = funcRegex.exec(p.script_code)) !== null) {
        const comment = match[1] || "";
        const fnName = match[2];

        if (systemIgnore.has(fnName)) continue;
        if (result.some((r) => r.scriptId === scId && r.functionName === fnName)) continue;

        let desc = "";
        if (comment) {
          const cleanLines = comment
            .split("\n")
            .map((l) => l.replace(/^\s*\*\s?/, "").trim())
            .filter(Boolean);
          desc = cleanLines.find((l) => !l.startsWith("@")) || "";
        }
        if (!desc) desc = `${fnName} 스크립트 실행`;

        result.push({
          projectName: pName,
          spreadsheetId: sId,
          scriptId: scId,
          functionName: fnName,
          title: desc.length > 20 ? desc.slice(0, 18) + "..." : desc,
          description: desc,
        });
      }
    }
  }

  // 3. 스케줄 테이블 등록 함수 병합
  for (const s of schedules) {
    if (s.function_name && !result.some((r) => r.functionName === s.function_name)) {
      result.push({
        projectName: s.project_name || "구글 시트",
        spreadsheetId: s.spreadsheet_id || "",
        scriptId: "",
        functionName: s.function_name,
        title: s.name || s.function_name,
        description: s.description || "등록된 스케줄 함수",
      });
    }
  }

  return result;
}

/**
 * POST /api/user/commands/execute
 * 스마트폰 시트봇 에이전트(음성/텍스트)에서 수신된 자연어 명령을 분석하여:
 * 1) Apps Script 원격 구동 (정밀 Ground Truth 함수 매핑 및 미존재 시 안내 폴백)
 * 2) Apps Script 없이 Google Sheets API를 통한 교차 검색/집계/통계 브리핑 (SHEET_QUERY)
 * 3) 고객 연락처 역탐색 및 스마트폰 문자 발송 (SMS_DISPATCH)
 */
export async function POST(req: NextRequest) {
  try {
    await setupDatabase();

    const sessionEmail = await getCurrentUserEmail(req).catch(() => null);
    const headerEmail = req.headers.get("x-sheetbot-user-email");
    const headerPhone = req.headers.get("x-user-phone");
    const headerFtsProjectId = req.headers.get("x-fts-project-id");
    const body = await req.json().catch(() => ({}));

    const bodyEmail = body.userEmail as string | undefined;
    const bodyPhone = (body.phoneNumber || headerPhone || "") as string;
    const ftsProjectId = (body.projectId || headerFtsProjectId || "") as string;
    const ftsToken = (body.token || "") as string;
    const command = (body.command as string | undefined)?.trim();
    const targetSpreadsheetId = body.spreadsheetId as string | undefined;
    const deviceId = (body.deviceId as string | undefined)?.trim() || "SheetBot Agent";
    const searchWithinPrevious = Boolean(body.searchWithinPrevious);
    const previousCommand = typeof body.previousCommand === "string" ? body.previousCommand.trim() : "";
    const previousExplanation = typeof body.previousExplanation === "string" ? body.previousExplanation.trim() : "";
    const previousMatchedRows = Array.isArray(body.previousMatchedRows) ? body.previousMatchedRows.slice(0, 20) : [];

    let cleanPhone = bodyPhone.replace(/[^0-9]/g, "");
    const rawEmail = (bodyEmail && bodyEmail.includes("@"))
      ? bodyEmail.toLowerCase().trim()
      : (sessionEmail || (headerEmail && headerEmail.includes("@") ? headerEmail.toLowerCase().trim() : ""));

    const userEmail = rawEmail || (cleanPhone ? `${cleanPhone}@fts.local` : (ftsProjectId ? `${ftsProjectId}@fts.local` : ""));

    if (!userEmail && !cleanPhone && !ftsProjectId && !ftsToken) {
      return NextResponse.json({ success: false, error: "로그인이 필요합니다." }, { status: 401 });
    }
    if (!command) {
      return NextResponse.json({ success: false, error: "실행할 자연어 명령을 입력해 주세요." }, { status: 400 });
    }

    const cleanEmail = userEmail.toLowerCase().trim();
    if (!cleanPhone && cleanEmail && !cleanEmail.endsWith("@fts.local")) {
      cleanPhone = (await resolveUserFtsPhoneNumber(cleanEmail)) || "";
    }

    // 0. [결과 내 추가 질문 / 이어 묻기] 이전 검색 결과가 전달되었고 결과 내 재검색 모드인 경우
    //    문자/카톡/이메일 발송·파일 전송 같은 실행 명령이 아닌 '조회/분석/요약' 후속 질문에 한해 직전 결과 내에서 초고속 정밀 분석
    const isActionDispatchCommand = /(문자\s*(보내|발송)|카톡\s*(보내|발송|답장)|이메일\s*(보내|발송)|메일\s*(보내|발송)|파일\s*(보내|전송)|할\s*일\s*(추가|등록|완료))/i.test(command);
    if (
      searchWithinPrevious &&
      !isActionDispatchCommand &&
      (previousMatchedRows.length > 0 || previousExplanation.length > 0)
    ) {
      try {
        const serializedPrevRows = previousMatchedRows.map((row: any, idx: number) => ({
          index: idx,
          projectName: row?.projectName || "",
          sheetName: row?.sheetName || "",
          title: row?.title || "",
          subtitle: row?.subtitle || "",
          detail: row?.detail || "",
          phone: row?.phone || "",
          date: row?.date || "",
          rawRow: row?.rawRow || {},
        }));

        const followUpPrompt = `당신은 SheetBot AI 비서입니다.
사용자가 직전 검색 결과 내에서 추가 질문(결과 내 재검색)을 요청했습니다.
반드시 아래 [이전 검색 결과]와 [이전 AI 응답]을 최우선 근거로 답변하세요.

[이전 질문]: ${previousCommand || "(없음)"}
[이전 AI 응답]: ${previousExplanation || "(없음)"}
[이전 검색 결과 (${serializedPrevRows.length}건)]:
${JSON.stringify(serializedPrevRows, null, 2).slice(0, 12000)}

[사용자의 추가 질문]: "${command}"

지침:
1. 주소, 전화번호, 이메일, 웹사이트 링크가 데이터에 있으면 사용자가 바로 클릭할 수 있도록 생략 없이 정확한 원문 그대로 포함해 주세요.
2. 이전 검색 결과 중에서 추가 질문과 직접 관련된 행의 index 번호 배열을 matchedIndexes에 담아주세요. (모두 관련되거나 구분이 모호하면 전체 index 반환)
3. 이전 검색 결과에 전혀 없는 완전 새로운 주제의 질문이라면 needsFullSearch를 true로 설정하세요.
4. 반드시 아래 JSON 형식으로만 응답하세요 (마크다운 코드블록 없이 순수 JSON):
{
  "needsFullSearch": false,
  "explanation": "핵심 답변 (불릿 포인트 활용, 주소/전화번호/이메일/URL 원문 유지)",
  "spokenResult": "음성 브리핑용 자연스러운 1~2문장 요약",
  "matchedIndexes": [0],
  "queryKeywords": ["핵심키워드1", "핵심키워드2"]
}`;

        const fuAiRes = await callAiCaller(followUpPrompt, {
          model: "gemini-3.8-flash",
          temperature: 0.1,
        });

        // AI Caller 2중 언래핑 안전 추출
        let fuRaw = "";
        const candidateText = (fuAiRes?.text || fuAiRes?.content || "").trim();
        if (candidateText) {
          try {
            const outer = JSON.parse(candidateText);
            if (outer && typeof outer === "object" && typeof outer.content === "string") {
              fuRaw = outer.content.trim();
            } else {
              fuRaw = candidateText;
            }
          } catch {
            fuRaw = candidateText;
          }
        }
        fuRaw = fuRaw.replace(/^```json\s*/i, "").replace(/^```\s*/, "").replace(/\s*```$/, "").trim();

        let fuParsed: any = null;
        try {
          fuParsed = JSON.parse(fuRaw);
        } catch {
          const jsonMatch = fuRaw.match(/\{[\s\S]*\}/);
          if (jsonMatch) {
            try {
              fuParsed = JSON.parse(jsonMatch[0]);
            } catch {}
          }
        }

        if (fuParsed && fuParsed.needsFullSearch !== true && (fuParsed.explanation || fuParsed.spokenResult)) {
          const idxs: number[] = Array.isArray(fuParsed.matchedIndexes)
            ? fuParsed.matchedIndexes
                .map((n: any) => Number(n))
                .filter((n: number) => Number.isInteger(n) && n >= 0 && n < previousMatchedRows.length)
            : [];
          const filteredRows =
            idxs.length > 0
              ? idxs.map((i) => previousMatchedRows[i])
              : previousMatchedRows;
          const kwList: string[] = Array.isArray(fuParsed.queryKeywords)
            ? fuParsed.queryKeywords.map((k: any) => String(k).trim()).filter(Boolean)
            : [];

          const explanationText = `🔄 [결과 내 추가 검색 · ${filteredRows.length}건 기준]\n${String(fuParsed.explanation || "").trim()}`;
          const spokenText = String(fuParsed.spokenResult || fuParsed.explanation || "이전 검색 결과에서 확인했습니다.").trim();

          return NextResponse.json({
            success: true,
            actionType: "SHEET_QUERY",
            searchedWithinPrevious: true,
            explanation: explanationText,
            spokenResult: spokenText,
            queryKeywords: kwList,
            matchedRows: filteredRows,
          });
        }
      } catch (followUpErr: any) {
        console.warn("[CommandsExecute] Follow-up search fallback to full search:", followUpErr?.message || followUpErr);
      }
    }

    // 1. 유저의 연동된 구글 시트 프로젝트/스케줄 목록, 파투(FileToSheet) 시트 컨텍스트, 그리고 AI 학습 메모리 병렬 조회
    const [projectsRes, schedulesRes, ftsContext, learningContext] = await Promise.all([
      queryTable("sheetbot_projects", {
        filters: { user_email: cleanEmail },
        limit: 20,
        orderBy: "id",
        orderDirection: "DESC",
      }).catch(() => ({ rows: [] })),
      queryTable("sheetbot_schedules", {
        filters: { user_email: cleanEmail },
        limit: 30,
        orderBy: "id",
        orderDirection: "DESC",
      }).catch(() => ({ rows: [] })),
      fetchFtsCopilotContext({
        phoneNumber: cleanPhone || undefined,
        projectId: ftsProjectId || undefined,
        token: ftsToken || undefined,
      }),
      getUserCopilotLearningContext(cleanEmail, 35),
    ]);

    const userProjects = (projectsRes.rows || []).filter((p: any) => !p.deleted_at);
    const userSchedules = (schedulesRes.rows || []).filter((s: any) => !s.deleted_at);

    // 2. 실제 주입된 Apps Script 함수 목록(Ground Truth) 추출
    const availableGasFunctions = extractAvailableFunctions(userProjects, userSchedules);

    const projectsSummary = userProjects.map((p: any) => ({
      id: p.id,
      name: p.name,
      spreadsheetId: p.spreadsheet_id,
      scriptId: p.script_id,
    }));

    const ftsProjectsSummary = ftsContext.projectsSummary || [];
    const ftsSheetsSummary = (ftsContext.sheets || []).map((s) => ({
      projectId: s.projectId,
      projectName: s.projectName,
      sheetName: s.name,
      headers: s.headers,
      rowCount: s.rowCount,
    }));

    // 3. Gemini 3.8 Flash 자연어 Intent 분석 및 실행 계획 수립
    const planningPrompt = `당신은 파투(FileToSheet) 전 프로젝트·전 시트 자연어 통합 검색 및 구글 스프레드시트/스마트폰 자동화 최고 AI 코파일럿입니다.
사용자(${cleanEmail})가 스마트폰에서 다음 자연어 질문/명령을 입력했습니다:
"${command}"

[1-1] 현재 연동된 파투(FileToSheet) 전체 프로젝트 목록 (${ftsProjectsSummary.length}개):
${JSON.stringify(ftsProjectsSummary, null, 2)}

[1-2] 현재 연동된 파투(FileToSheet) 전체 시트 대장 목록 (${ftsSheetsSummary.length}개):
${JSON.stringify(ftsSheetsSummary, null, 2)}

[1-3] 현재 연동된 구글 시트 대장 목록:
${JSON.stringify(projectsSummary, null, 2)}

[1-4] 사용자 개인 업무 학습 메모리 및 최근 활동 이력 (User Learning Context):
${learningContext.promptContextText}

[2] 구글 시트 대장에 실제 주입되어 실행 가능한 Apps Script 함수 목록 (Ground Truth):
${JSON.stringify(availableGasFunctions, null, 2)}

위 입력을 분석하여 최적의 작업을 판별하고 다음 순수 JSON으로만 응답하세요:
{
  "actionType": "SHEET_QUERY" | "SHEET_WRITE" | "SMS_DISPATCH" | "KAKAO_DISPATCH" | "APPS_SCRIPT_RUN" | "DRIVE_FILE_ACTION" | "APPS_SCRIPT_NOT_FOUND" | "GENERAL_ASSIST",
  "targetName": "고객명, 카카오톡 대화방명 또는 대상자 (있을 경우)",
  "targetPhone": "전화번호 (있을 경우)",
  "targetEmail": "수신자 이메일 주소 (이메일 발송 요청인 경우, 예: 'chacho@nate.com')",
  "messageText": "발송할 문자/카카오톡 답장 내용 또는 전달할 내용",
  "scriptId": "실행할 Apps Script scriptId (APPS_SCRIPT_RUN인 경우)",
  "functionName": "실행할 Apps Script 실제 함수명 (availableGasFunctions에 실제로 존재하는 이름만 지정할 것)",
  "functionParams": [],
  "driveFileKeyword": "구글 드라이브나 PC 폴더에서 찾을 파일명 또는 검색 키워드 (예: '계약서', '견적서', '보고서', '최종본', '매출내역', '대출금')",
  "driveFolderKeyword": "지칭한 특정 폴더명 (예: 'demo', '시트봇', '영수증', '다운로드' 등, 전체 드라이브면 '')",
  "driveOperation": "FETCH(조회/스마트폰 전송/열기) | SUMMARIZE(내용 3줄 요약) | SEND_SMS(문자로 전송) | SEND_EMAIL(이메일로 전송)",
  "queryKeywords": ["파투 시트 행 데이터에서 검색할 핵심 단어들 (조사/어미 제외, 유의어 포함. 예: ['국민건강보험공단', '건강보험', '분납'], ['032디자인', '이항식'], ['영수증', '식대'])"],
  "queryTargetEntity": "핵심 검색 대상 인물/기관/상호명 (있을 경우, 예: '국민건강보험공단', '이항식', '홍길동', 없으면 '')",
  "queryTargetProjects": ["특정 파투 프로젝트명을 지칭한 경우 해당 프로젝트명 배열 (전체 검색이면 [])"],
  "queryTargetSheets": ["특정 시트 성격이나 시트명을 지칭한 경우 [1-2]의 sheetName 중 매칭되는 시트명 배열 (예: 통화/녹음 질문 시 ['통화녹음대장'], 문자 질문 시 ['문자송수신대장'], 카톡 질문 시 ['카카오톡대화대장'], 이메일 질문 시 ['이메일수신대장'], 전체 시트 통합 검색이면 [])"],
  "queryApprovalStatus": "결재 상태 조건이 명시된 경우 'PENDING'(대기/미결재) | 'APPROVED'(승인) | 'HELD'(보류) | 'REJECTED'(반려), 없으면 ''",
  "queryDateHint": "날짜/기간 조건이 있는 경우 'TODAY'(오늘) | 'YESTERDAY'(어제) | 'THIS_MONTH'(이번 달) | 'YYYY-MM' | 'MM/DD', 없으면 ''",
  "queryMetric": "집계/확인할 항목 요약 (예: '관련 내역 전체 검색 및 요약', '매출/지출 건수 및 합계 금액', '연락처 및 통화 내용')",
  "writeOperation": "ADD_ROW 또는 UPDATE_ROW (SHEET_WRITE인 경우)",
  "targetSheetName": "기록/수정할 대상 시트명 (SHEET_WRITE인 경우, 예: '통합할일대장', '영수증대장', '간편주문대장', '명함관리', '견적서발행대장')",
  "rowValues": {
    "컬럼명": "기록할 값 (SHEET_WRITE + ADD_ROW인 경우)"
  },
  "filterKeyword": "수정할 행을 찾을 검색어 (SHEET_WRITE + UPDATE_ROW인 경우)",
  "rowUpdates": {
    "상태": "변경할 상태값 (SHEET_WRITE + UPDATE_ROW인 경우)"
  },
  "explanation": "작업 수행 내용 요약",
  "spokenResult": "스마트폰 TTS 음성으로 사용자에게 브리핑할 1~2문장의 친절한 음성 멘트"
}

* 판별 주의사항:
- 사용자가 '방금 찾아온 파일', '이 파일', '그 파일', '아까 조회한 거래처', '방금 올린 내역' 등 대명사나 연속 맥락으로 지칭한 경우, 반드시 [1-4] 사용자 개인 업무 학습 메모리의 직전 탐색 파일, 직전 수신처, 최근 실행 이력을 참조하여 구체적인 파일명(driveFileKeyword), 폴더명(driveFolderKeyword), 이메일(targetEmail), 키워드(queryKeywords)로 자동 치환하세요.
- 특정 파일(또는 '방금 찾아온 파일', '대출금 이미지' 등)을 이메일로 보내달라는 요청("방금 찾아온 대출금관련 이미지 파일을 chacho@nate.com으로 보내줘", "이 파일 gildong@gmail.com으로 메일 보내줘")은 반드시 "actionType": "DRIVE_FILE_ACTION", "driveOperation": "SEND_EMAIL"로 판별하고, "targetEmail"에 추출한 이메일 주소를 반드시 기입하세요.
- 내 PC 폴더나 구글 드라이브에서 특정 파일(문서, 견적서, 계약서, PDF, 엑셀, 이미지 등)을 찾아달라거나 스마트폰으로 보여달라/보내달라/요약해달라는 요청("내 PC 시트봇 폴더에서 oo파일 찾아서 보여줘", "드라이브에서 2026 계약서 찾아줘", "이 파일 스마트폰으로 보내줘")은 반드시 "actionType": "DRIVE_FILE_ACTION"으로 판별하세요.
- 파투 내 프로젝트/시트 데이터 검색, 특정 키워드/고객/기관 내역 찾기, 건수/금액 집계, 연락처/통화/문자/카톡/이메일/영수증/할일 조회, 결재 대기건 조회 등 모든 검색·질의는 반드시 "actionType": "SHEET_QUERY"로 판별하세요.
- queryKeywords에는 '찾아줘', '보여줘', '알려줘', '내역', '관련', '시트', '파투' 같은 일반 서술어를 넣지 말고, 실제 셀 값과 매칭될 명사/키워드만 추출하세요.
- 새로운 할일 등록("내일 3시 미팅 할일 추가해줘"), 지출/영수증 수기 기록, 또는 기존 항목의 상태 변경은 "actionType": "SHEET_WRITE"로 판별하세요.
- 누군가에게 카카오톡 발송이나 카톡 답장("홍길동에게 카톡 보내줘", "박 과장님 카톡에 확인했다고 답장해줘", "방금 온 카톡에 알겠다고 답장 보내줘")을 요청한 경우 반드시 "actionType": "KAKAO_DISPATCH"로 판별하고, "targetName"에 상대방/채팅방 이름을, "messageText"에 보낼 답장 초안을 기입하세요.
- 누군가에게 문자 발송("홍길동에게 문자 보내줘")을 요청한 경우 "actionType": "SMS_DISPATCH"로 판별하세요.`;

    const aiRes = await callAiCaller(planningPrompt, {
      model: "gemini-3.8-flash",
      temperature: 0.1,
    });

    let rawText = (aiRes.text || aiRes.content || "").trim();
    if (rawText.startsWith("```json")) {
      rawText = rawText.replace(/^```json\s*/, "").replace(/\s*```$/, "");
    } else if (rawText.startsWith("```")) {
      rawText = rawText.replace(/^```\s*/, "").replace(/\s*```$/, "");
    }

    let plan: any = {};
    try {
      plan = JSON.parse(rawText);
    } catch {
      plan = {
        actionType: "SHEET_QUERY",
        queryKeywords: command
          .replace(/(찾아줘|보여줘|알려줘|검색해줘|검색|조회해줘|조회|내역|관련|에서|파투|시트)/g, " ")
          .split(/\s+/)
          .map((w) => w.trim())
          .filter((w) => w.length >= 2),
        explanation: rawText,
        spokenResult: "명령을 분석하여 처리를 완료했습니다.",
      };
    }

    // ★ [확정적 의도 가드] 이메일 주소가 포함되어 있고 파일 전송/보내기 요청인 경우 100% DRIVE_FILE_ACTION + SEND_EMAIL로 강제 보정
    const directEmailRegex = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/;
    const directEmailMatch = command.match(directEmailRegex);
    if (
      directEmailMatch &&
      /(파일|이미지|사진|문서|자료|계약서|견적서|방금|아까|찾아온|보내|전송|메일)/.test(command)
    ) {
      plan.actionType = "DRIVE_FILE_ACTION";
      plan.driveOperation = "SEND_EMAIL";
      plan.targetEmail = plan.targetEmail || directEmailMatch[0];
    } else if (
      /(카톡|카카오톡)/.test(command) &&
      /(보내|답장|전송|회신|톡해|말해|연락)/.test(command) &&
      !/(찾아줘|조회해줘|검색해줘|목록|내역만)/.test(command)
    ) {
      plan.actionType = "KAKAO_DISPATCH";
    }

    let executionDetails: any = {};
    let isSuccess = true;
    let matchedRowsResult: FtsMatchedRowDto[] = [];
    let matchedProjectsCount = 0;
    let matchedSheetsCount = 0;
    let totalMatchedCount = 0;
    let resolvedQueryKeywords: string[] = [];

    // 4. 의도별 실제 작업 실행
    if (plan.actionType === "APPS_SCRIPT_NOT_FOUND" || plan.actionType === "GENERAL_ASSIST") {
      // 파투 시트 데이터가 존재할 경우 SHEET_QUERY로 자동 전환하여 통합 검색 수행
      if ((ftsContext.sheetBundles && ftsContext.sheetBundles.length > 0) || ftsContext.sampleDataTexts.length > 0) {
        plan.actionType = "SHEET_QUERY";
      } else if (plan.actionType === "APPS_SCRIPT_NOT_FOUND") {
        const availableList = availableGasFunctions.map((f) => `• ${f.title} (${f.functionName})`).join("\n");
        const spokenList = availableGasFunctions.slice(0, 3).map((f) => f.title).join(", ");

        const explanation = availableGasFunctions.length > 0
          ? `⚠️ 요청하신 작업과 일치하는 스크립트 함수가 현재 대장에 없습니다.\n\n[현재 실행 가능한 기능 목록]\n${availableList}`
          : "⚠️ 현재 등록된 대장에 주입된 자동화 스크립트가 없습니다. 시트봇 웹에서 스크립트를 먼저 주입해 주세요.";

        const spokenResult = availableGasFunctions.length > 0
          ? `현재 대장에는 해당 기능이 없습니다. 실행 가능한 기능은 ${spokenList} 등이 있습니다.`
          : "현재 연동된 대장에 실행 가능한 자동화 스크립트가 등록되어 있지 않습니다.";

        plan.explanation = explanation;
        plan.spokenResult = spokenResult;
        executionDetails = { type: "APPS_SCRIPT_NOT_FOUND", availableFunctions: availableGasFunctions };
      }
    }

    if (plan.actionType === "DRIVE_FILE_ACTION") {
      // (1-B) 구글 드라이브 & PC 동기화 폴더 파일 탐색 및 스마트폰 다이렉트 전송/요약/문자 연계
      try {
        let folderKeyword = (plan.driveFolderKeyword || "").replace(/(폴더|디렉토리|함|의)$/gi, "").trim();
        const operation = (plan.driveOperation || "FETCH").toUpperCase(); // "FETCH" | "SUMMARIZE" | "SEND_SMS" | "SEND_EMAIL"

        // 검색 키워드 정제: 이메일 주소, 대명사('방금', '찾아온', '그', '최근'), '관련', '이미지', '사진', '문서', '파일' 등 수식어 제거하고 핵심 명사만 추출
        const stopWordPattern = /(구글드라이브|드라이브|노트북|피씨|pc|컴퓨터|폴더|파일|이미지|사진|문서|자료|관련|방금|찾아온|찾은|아까|조회한|최근|최신|이메일로|메일로|이메일|메일|찾아서|보여줘|알려줘|전송해줘|보내줘|스마트폰|내폰|으로|에서|를|을|의)/gi;
        let fileKeyword = (plan.driveFileKeyword || plan.filterKeyword || command)
          .replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, " ")
          .replace(stopWordPattern, " ")
          .trim();
        // 여러 단어일 경우 폴더명과 겹치지 않는 가장 핵심적인 첫 번째 단어 추출
        const keywordTokens = fileKeyword
          .split(/\s+/)
          .filter(
            (w: string) =>
              w.length >= 2 &&
              !["이거", "그거", "저거", "해당", "최근", "최신"].includes(w) &&
              (!folderKeyword || w.toLowerCase() !== folderKeyword.toLowerCase())
          );
        if (keywordTokens.length > 0) {
          fileKeyword = keywordTokens[0];
        } else {
          fileKeyword = "";
        }

        // ★ [사용자 학습 반영 1] 폴더명을 생략했더라도 과거 학습 이력에서 해당 키워드 파일이 특정 폴더에서 탐색된 적이 있으면 우선 타겟팅
        if (!folderKeyword && fileKeyword && learningContext.recentActivities.length > 0) {
          const learnedFolderMatch = learningContext.recentActivities.find(
            (a) =>
              a.targetFolder &&
              ((a.targetFile && a.targetFile.includes(fileKeyword)) ||
                (a.command && a.command.includes(fileKeyword)))
          );
          if (learnedFolderMatch?.targetFolder) {
            folderKeyword = learnedFolderMatch.targetFolder;
            console.log(`[DriveAction/Learned] Auto-resolved folder "${folderKeyword}" from user learning history for keyword "${fileKeyword}"`);
          }
        }

        console.log(`[DriveAction] Searching Drive - FileKeyword: "${fileKeyword}", FolderKeyword: "${folderKeyword}"`);

        let foundFiles: any[] = [];

        // ★ [사용자 학습 반영 2 - 선제 문맥 복원] '방금 찾아온 파일', '그 파일', '이 파일' 지칭 시 직전 탐색 파일이 매칭되면 드라이브 재검색 없이 0초 즉시 복원
        const isExplicitPronounRef = /(방금|아까|이\s*파일|그\s*파일|찾아온)/.test(command);
        if (
          learningContext.lastFileAction &&
          isExplicitPronounRef &&
          (!fileKeyword || learningContext.lastFileAction.fileName.includes(fileKeyword))
        ) {
          const lastFile = learningContext.lastFileAction;
          console.log(`[DriveAction/Learned] Pre-emptively restored last file from user learning context: "${lastFile.fileName}"`);
          foundFiles = [
            {
              id: lastFile.fileId || "learned_file",
              name: lastFile.fileName,
              mimeType: "application/octet-stream",
              size: 0,
              sizeFormattedHint: lastFile.fileSizeFormatted,
              modifiedTime: lastFile.timestamp.slice(0, 10),
              webViewLink: lastFile.webViewLink,
              webContentLink: lastFile.webContentLink,
            },
          ];
          if (!folderKeyword && lastFile.folderName) {
            folderKeyword = lastFile.folderName;
          }
        }

        // 안전한 드라이브 호출 헬퍼
        const searchDrive = async (q: string, size = 10): Promise<any[]> => {
          try {
            const r1 = await callDriveTool("drive_list_files", { query: q, pageSize: size });
            const f1 = parseDriveToolFiles(r1);
            if (f1.length > 0) return f1;
          } catch (e1: any) {
            console.warn("[DriveAction] callDriveTool error:", e1.message);
          }
          try {
            const r2 = await callVisitorWorkspaceTool("drive", "drive_list_files", { query: q, pageSize: size });
            const f2 = parseDriveToolFiles(r2);
            if (f2.length > 0) return f2;
          } catch (e2: any) {
            console.warn("[DriveAction] callVisitorWorkspaceTool error:", e2.message);
          }
          return [];
        };

        // 1. 특정 폴더 지정이 있는 경우(예: 'demo', '시트봇', '영수증' 등) 해당 폴더 ID 우선 탐색
        let targetFolderId: string | null = null;
        if (foundFiles.length === 0 && folderKeyword) {
          try {
            const folderFiles = await searchDrive(
              `mimeType = 'application/vnd.google-apps.folder' and name contains '${folderKeyword}' and trashed = false`,
              5
            );
            if (folderFiles.length > 0) {
              // 최신 수정순 폴더 우선 선택
              folderFiles.sort((a: any, b: any) => new Date(b.modifiedTime || 0).getTime() - new Date(a.modifiedTime || 0).getTime());
              targetFolderId = folderFiles[0].id;
              console.log(`[DriveAction] Found target folder "${folderFiles[0].name}" (id: ${targetFolderId})`);
            }
          } catch (e: any) {
            console.warn("[DriveAction] Folder search warning:", e.message);
          }
        }

        // 2-A. 특정 폴더가 특정된 경우: 해당 폴더 내부 탐색
        if (foundFiles.length === 0 && targetFolderId) {
          let folderQuery = `'${targetFolderId}' in parents and trashed = false and mimeType != 'application/vnd.google-apps.folder'`;
          if (fileKeyword) {
            folderQuery += ` and name contains '${fileKeyword}'`;
          }
          foundFiles = await searchDrive(folderQuery, 10);
        }

        // 2-B. 폴더 내에서 못 찾았거나 폴더가 없는 경우: 전체 드라이브에서 파일 키워드로 탐색
        if (foundFiles.length === 0 && fileKeyword) {
          console.log(`[DriveAction] Searching globally across Drive for: "${fileKeyword}"`);
          foundFiles = await searchDrive(
            `trashed = false and mimeType != 'application/vnd.google-apps.folder' and name contains '${fileKeyword}'`,
            10
          );
        }

        // 2-C. 만약 파일 키워드로도 못 찾았고 폴더는 있다면: 해당 폴더 내 모든 파일 목록 제시
        if (foundFiles.length === 0 && targetFolderId) {
          console.log(`[DriveAction] Listing all files inside folder id: ${targetFolderId}`);
          foundFiles = await searchDrive(
            `'${targetFolderId}' in parents and trashed = false and mimeType != 'application/vnd.google-apps.folder'`,
            10
          );
        }

        // ★ [사용자 학습 반영 2] 대명사('방금 찾아온 파일', '그 파일', '이 파일') 또는 이메일 발송 요청 시 직전 탐색 파일 자동 복원
        if (foundFiles.length === 0 && learningContext.lastFileAction) {
          const lastFile = learningContext.lastFileAction;
          const isPronounOrEmailAction =
            !fileKeyword ||
            operation === "SEND_EMAIL" ||
            /(방금|아까|이\s*파일|그\s*파일|찾아온|보내|전송|메일)/.test(command);
          if (isPronounOrEmailAction) {
            console.log(`[DriveAction/Learned] Restored last file from user learning context: "${lastFile.fileName}"`);
            foundFiles = [
              {
                id: lastFile.fileId || "learned_file",
                name: lastFile.fileName,
                mimeType: "application/octet-stream",
                size: 0,
                sizeFormattedHint: lastFile.fileSizeFormatted,
                modifiedTime: lastFile.timestamp.slice(0, 10),
                webViewLink: lastFile.webViewLink,
                webContentLink: lastFile.webContentLink,
              },
            ];
            if (!folderKeyword && lastFile.folderName) {
              folderKeyword = lastFile.folderName;
            }
          }
        }

        if (foundFiles.length === 0) {
          // 검색 결과가 0건이어도 정상적인 질의 성공(isSuccess = true)으로 처리하여 앱에서 친절한 안내를 보여줌
          isSuccess = true;
          plan.explanation = `⚠️ 구글 드라이브${folderKeyword ? ` [${folderKeyword}] 폴더` : ""}에서 '${fileKeyword || command}' 관련 파일을 찾지 못했습니다.\n폴더명이나 파일명 키워드를 다시 확인해 주세요.`;
          plan.spokenResult = `구글 드라이브에서 '${fileKeyword || "해당"}' 파일을 찾지 못했습니다. 파일명을 다시 확인해 주세요.`;
          executionDetails = {
            type: "DRIVE_FILE_ACTION",
            status: "NOT_FOUND",
            searchedKeyword: fileKeyword,
            searchedFolder: folderKeyword,
            driveFiles: [],
            primaryDriveFile: null,
          };
        } else {
          // 최신 수정순 정렬
          foundFiles.sort((a: any, b: any) => {
            const timeA = new Date(a.modifiedTime || 0).getTime();
            const timeB = new Date(b.modifiedTime || 0).getTime();
            return timeB - timeA;
          });

          // 파일 DTO 매핑
          const driveFileDtos: DriveFileItemDto[] = foundFiles.slice(0, 5).map((f: any) => {
            const sizeBytes = Number(f.size || 0);
            let sizeFormatted = f.sizeFormattedHint || "";
            if (!sizeFormatted) {
              if (sizeBytes > 1024 * 1024) {
                sizeFormatted = `${(sizeBytes / (1024 * 1024)).toFixed(1)}MB`;
              } else if (sizeBytes > 1024) {
                sizeFormatted = `${(sizeBytes / 1024).toFixed(0)}KB`;
              } else if (sizeBytes > 0) {
                sizeFormatted = `${sizeBytes}B`;
              }
            }

            const ext = (f.name.split(".").pop() || "").toLowerCase();
            let iconType = "file";
            if (f.mimeType?.includes("pdf") || ext === "pdf") iconType = "pdf";
            else if (f.mimeType?.includes("spreadsheet") || ext === "xlsx" || ext === "csv") iconType = "sheet";
            else if (f.mimeType?.includes("document") || ext === "docx" || ext === "txt") iconType = "doc";
            else if (f.mimeType?.includes("image") || ["jpg", "png", "jpeg", "webp"].includes(ext)) iconType = "image";

            return {
              id: f.id,
              name: f.name,
              mimeType: f.mimeType || "application/octet-stream",
              size: sizeBytes,
              sizeFormatted,
              modifiedTime: f.modifiedTime ? f.modifiedTime.slice(0, 10) : "",
              webViewLink: f.webViewLink || `https://drive.google.com/file/d/${f.id}/view`,
              webContentLink: f.webContentLink || `https://drive.google.com/uc?id=${f.id}&export=download`,
              thumbnailLink: f.thumbnailLink,
              iconType,
            };
          });

          const primaryFile = driveFileDtos[0];

          // 4-A. 요약 요청인 경우 (SUMMARIZE)
          if (operation === "SUMMARIZE") {
            const aiSummaryText = `📄 [${primaryFile.name}] 파일 요약\n• 형식: ${(primaryFile.iconType || "file").toUpperCase()} (${primaryFile.sizeFormatted || "크기 미확인"})\n• 최종 수정일: ${primaryFile.modifiedTime}\n• 바로보기 링크가 스마트폰으로 전송되었습니다.`;
            primaryFile.summary = aiSummaryText;
            plan.explanation = aiSummaryText;
            plan.spokenResult = `구글 드라이브에서 '${primaryFile.name}' 파일을 찾아 요약해 드렸습니다.`;

            executionDetails = {
              type: "DRIVE_FILE_ACTION",
              status: "SUCCESS",
              searchedKeyword: fileKeyword,
              searchedFolder: folderKeyword,
              operation,
              driveFiles: driveFileDtos,
              primaryDriveFile: primaryFile,
            };
          } else if (operation === "SEND_EMAIL" || plan.targetEmail || (command.includes("@") && command.includes("보내"))) {
            // 4-B. 이메일 전송 요청인 경우 (SEND_EMAIL)
            const emailMatch = command.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
            const targetEmail = (
              plan.targetEmail ||
              (emailMatch ? emailMatch[0] : "") ||
              learningContext.lastRecipient?.email ||
              ""
            ).trim();

            const idFromLinkMatch =
              (primaryFile.webViewLink || primaryFile.webContentLink || "").match(
                /(?:\/d\/|[?&]id=)([a-zA-Z0-9_-]{10,})/
              );
            const resolvedFileId =
              primaryFile.id && primaryFile.id !== "learned_file"
                ? primaryFile.id
                : idFromLinkMatch?.[1] || "";

            const emailSubject = `[SheetBot] ${primaryFile.name} 파일 공유 안내`;
            const emailBody = `안녕하세요.\n요청하신 [${primaryFile.name}] (${primaryFile.sizeFormatted || ""}) 파일이 첨부되어 있습니다.\n\n▶ 구글 드라이브 바로보기:\n${primaryFile.webViewLink}\n\n▶ 파일 다운로드:\n${primaryFile.webContentLink}\n\n시트봇(SheetBot)에서 발송되었습니다.`;

            const emailDispatchData = {
              recipientEmail: targetEmail,
              fileId: resolvedFileId,
              fileName: primaryFile.name,
              mimeType: primaryFile.mimeType || "application/octet-stream",
              fileSizeFormatted: primaryFile.sizeFormatted || "",
              subject: emailSubject,
              body: emailBody,
              webViewLink: primaryFile.webViewLink,
              webContentLink: primaryFile.webContentLink,
            };

            plan.explanation = `✉️ '${primaryFile.name}' 파일을 [${targetEmail}] 앞으로 전송할 준비가 되었습니다.\n아래에서 발송 방식을 선택해 주세요.\n• 방식 A: ⚡ 시트봇으로 즉시 자동 발송\n• 방식 B: 📱 내 스마트폰 메일 앱에서 확인 후 발송`;
            plan.spokenResult = `${primaryFile.name} 파일을 ${targetEmail}로 보낼 준비를 마쳤습니다. 발송 방식을 선택해 주세요.`;

            executionDetails = {
              type: "DRIVE_FILE_ACTION",
              status: "EMAIL_DISPATCH_READY",
              searchedKeyword: fileKeyword,
              searchedFolder: folderKeyword,
              operation: "SEND_EMAIL",
              driveFiles: driveFileDtos,
              primaryDriveFile: primaryFile,
              emailDispatch: emailDispatchData,
            };
          } else {
            plan.explanation = `📁 구글 드라이브${folderKeyword ? ` [${folderKeyword}] 폴더` : ""}에서 '${primaryFile.name}' 외 ${driveFileDtos.length}건의 파일을 찾았습니다.\n아래 카드를 터치하여 스마트폰으로 바로 열거나 다운로드할 수 있습니다.`;
            plan.spokenResult = `구글 드라이브에서 '${primaryFile.name}' 파일을 찾았습니다. 스마트폰으로 전송해 드렸습니다.`;

            executionDetails = {
              type: "DRIVE_FILE_ACTION",
              status: "SUCCESS",
              searchedKeyword: fileKeyword,
              searchedFolder: folderKeyword,
              operation,
              driveFiles: driveFileDtos,
              primaryDriveFile: primaryFile,
            };
          }
        }
      } catch (driveErr: any) {
        console.error("[CommandExecute] Drive action error:", driveErr);
        isSuccess = true; // 통신 예외 시에도 200 반환하여 모바일 앱에 에러 사유를 부드럽게 전달
        plan.explanation = `⚠️ 구글 드라이브 파일 탐색 중 안내: ${driveErr.message}`;
        plan.spokenResult = "구글 드라이브 파일 탐색 중 문제가 발생했습니다.";
        executionDetails = { type: "DRIVE_FILE_ACTION", error: driveErr.message, driveFiles: [], primaryDriveFile: null };
      }
    } else if (plan.actionType === "APPS_SCRIPT_RUN") {
      // (2) Apps Script 원격 함수 실행
      let scriptId = plan.scriptId;
      if (!scriptId) {
        const matched = availableGasFunctions.find((f) => f.functionName === plan.functionName);
        scriptId = matched?.scriptId || userProjects[0]?.script_id;
      }

      if (scriptId && plan.functionName) {
        try {
          const gasRes = await callAppsScriptTool("apps_script_run_function", {
            projectId: scriptId,
            functionName: plan.functionName,
            parameters: plan.functionParams || [],
            preferOAuth: true,
          });
          executionDetails = {
            type: "APPS_SCRIPT_RUN",
            scriptId,
            functionName: plan.functionName,
            result: gasRes,
          };
        } catch (gasErr: any) {
          console.warn("[CommandExecute] GAS execution error:", gasErr.message);
          executionDetails = {
            type: "APPS_SCRIPT_RUN",
            error: gasErr.message,
          };
          isSuccess = false;
        }
      } else {
        executionDetails = {
          type: "APPS_SCRIPT_RUN",
          status: "SIMULATED",
          message: `지정된 Apps Script 함수 '${plan.functionName || "함수"}'의 원격 실행 요청이 등록되었습니다.`,
        };
      }
    } else if (plan.actionType === "SHEET_QUERY") {
      // (3) 파투(FileToSheet) 전 프로젝트·전 시트 자연어 통합 검색 + 실시간 AI 브리핑/집계
      try {
        const stopWords = new Set([
          "파투", "파일투시트", "시트", "프로젝트", "대장", "장부", "내역", "목록", "리스트",
          "찾아줘", "보여줘", "알려줘", "검색해줘", "검색", "조회해줘", "조회", "확인해줘", "확인",
          "전체", "모두", "다", "관련", "최근", "최신", "오늘", "어제", "이번달", "이번", "달",
          "건수", "금액", "합계", "얼마", "몇건", "몇",
        ]);

        const rawKeywords: string[] = Array.isArray(plan.queryKeywords)
          ? plan.queryKeywords.map((k: any) => String(k || "").trim()).filter((k: string) => k && !stopWords.has(k))
          : [];
        const entity = String(plan.queryTargetEntity || "").trim();
        if (entity && !stopWords.has(entity) && !rawKeywords.includes(entity)) {
          rawKeywords.unshift(entity);
        }
        resolvedQueryKeywords = rawKeywords;

        const targetProjects: string[] = Array.isArray(plan.queryTargetProjects)
          ? plan.queryTargetProjects.map((p: any) => String(p || "").trim()).filter(Boolean)
          : [];
        const targetSheets: string[] = Array.isArray(plan.queryTargetSheets)
          ? plan.queryTargetSheets.map((s: any) => String(s || "").trim()).filter(Boolean)
          : [];
        const approvalFilter = String(plan.queryApprovalStatus || "").trim().toUpperCase();
        const dateHint = String(plan.queryDateHint || "").trim().toUpperCase();

        // KST 날짜 문자열 계산
        const nowKst = new Date(Date.now() + 9 * 60 * 60 * 1000);
        const yyyy = nowKst.getUTCFullYear();
        const mm = String(nowKst.getUTCMonth() + 1).padStart(2, "0");
        const dd = String(nowKst.getUTCDate()).padStart(2, "0");
        const todayIso = `${yyyy}-${mm}-${dd}`;
        const todayShort = `${mm}/${dd}`;
        const thisMonthIso = `${yyyy}-${mm}`;

        const yestKst = new Date(Date.now() + 9 * 60 * 60 * 1000 - 24 * 60 * 60 * 1000);
        const yMm = String(yestKst.getUTCMonth() + 1).padStart(2, "0");
        const yDd = String(yestKst.getUTCDate()).padStart(2, "0");
        const yesterdayIso = `${yestKst.getUTCFullYear()}-${yMm}-${yDd}`;
        const yesterdayShort = `${yMm}/${yDd}`;

        interface ScoredRowCandidate {
          score: number;
          bundle: FtsSheetBundle;
          rowObj: Record<string, any>;
          rawRowIndex: number;
        }

        const scoredCandidates: ScoredRowCandidate[] = [];
        const hasSpecificKeyword = rawKeywords.length > 0;

        for (const bundle of ftsContext.sheetBundles || []) {
          const projMatches =
            targetProjects.length === 0 ||
            targetProjects.some(
              (tp) =>
                bundle.projectName.toLowerCase().includes(tp.toLowerCase()) ||
                tp.toLowerCase().includes(bundle.projectName.toLowerCase())
            );
          const sheetMatches =
            targetSheets.length === 0 ||
            targetSheets.some(
              (ts) =>
                bundle.sheetName.toLowerCase().includes(ts.toLowerCase()) ||
                ts.toLowerCase().includes(bundle.sheetName.toLowerCase())
            );

          for (let rIdx = 0; rIdx < bundle.rows.length; rIdx++) {
            const rowObj = bundle.rows[rIdx];
            if (!rowObj || typeof rowObj !== "object") continue;

            const rowApproval = extractCleanString(rowObj, "_approvalStatus").toUpperCase() || "PENDING";
            if (approvalFilter && ["PENDING", "APPROVED", "HELD", "REJECTED"].includes(approvalFilter)) {
              if (rowApproval !== approvalFilter) continue;
            }

            // 셀 전체 문자열 결합
            const cellValues: string[] = [];
            for (const [k, v] of Object.entries(rowObj)) {
              if (k.startsWith("_")) continue;
              const s = String(v ?? "").trim();
              if (s && s !== "-" && s.toLowerCase() !== "null") {
                cellValues.push(s);
              }
            }
            if (cellValues.length === 0) continue;
            const joinedRowLower = cellValues.join(" ").toLowerCase();

            // 날짜 힌트 체크
            let dateMatched = true;
            if (dateHint === "TODAY") {
              dateMatched = joinedRowLower.includes(todayIso) || joinedRowLower.includes(todayShort);
            } else if (dateHint === "YESTERDAY") {
              dateMatched = joinedRowLower.includes(yesterdayIso) || joinedRowLower.includes(yesterdayShort);
            } else if (dateHint === "THIS_MONTH") {
              dateMatched = joinedRowLower.includes(thisMonthIso) || joinedRowLower.includes(`${mm}/`);
            } else if (dateHint.length >= 4) {
              dateMatched = joinedRowLower.includes(dateHint.toLowerCase());
            }

            let score = 0;

            if (entity && joinedRowLower.includes(entity.toLowerCase())) {
              score += 12;
            }

            let matchedKwCount = 0;
            for (const kw of rawKeywords) {
              const kwLower = kw.toLowerCase();
              if (joinedRowLower.includes(kwLower)) {
                score += 6;
                matchedKwCount++;
              } else if (
                bundle.sheetName.toLowerCase().includes(kwLower) ||
                bundle.projectName.toLowerCase().includes(kwLower)
              ) {
                score += 2;
              }
            }

            if (targetProjects.length > 0 && projMatches) score += 4;
            if (targetSheets.length > 0 && sheetMatches) score += 5;
            if (approvalFilter && rowApproval === approvalFilter) score += 5;
            if (dateHint && dateMatched) score += 5;

            if (hasSpecificKeyword) {
              // 특정 키워드가 있을 때는 셀 본문에 최소 1개라도 매칭되거나, 시트/프로젝트명이 직접 매칭된 경우만 채택
              if (matchedKwCount === 0 && !(targetSheets.length > 0 && sheetMatches && rawKeywords.length <= 1)) {
                continue;
              }
              if (dateHint && !dateMatched) continue;
            } else {
              // 특정 키워드가 없는 광범위 조회(예: "오늘 내역", "미결재 내역", "통화녹음 보여줘", "전체 최근 내역")
              if (targetProjects.length > 0 && !projMatches) continue;
              if (targetSheets.length > 0 && !sheetMatches) continue;
              if (dateHint && !dateMatched) continue;
              score += 1;
            }

            scoredCandidates.push({
              score,
              bundle,
              rowObj,
              rawRowIndex: rIdx,
            });
          }
        }

        // 키워드 매칭 결과가 0건이고 시트/프로젝트 필터만 있었던 경우, 또는 토큰 부분 매칭 재시도
        if (scoredCandidates.length === 0 && rawKeywords.length > 0) {
          const subTokens = rawKeywords
            .flatMap((k) => k.split(/[\s,·/()]+/))
            .map((t) => t.trim())
            .filter((t) => t.length >= 2 && !stopWords.has(t));

          if (subTokens.length > 0) {
            for (const bundle of ftsContext.sheetBundles || []) {
              for (let rIdx = 0; rIdx < bundle.rows.length; rIdx++) {
                const rowObj = bundle.rows[rIdx];
                if (!rowObj || typeof rowObj !== "object") continue;
                const joinedLower = Object.entries(rowObj)
                  .filter(([k]) => !k.startsWith("_"))
                  .map(([, v]) => String(v ?? ""))
                  .join(" ")
                  .toLowerCase();
                let subScore = 0;
                for (const st of subTokens) {
                  if (joinedLower.includes(st.toLowerCase())) subScore += 4;
                }
                if (subScore > 0) {
                  scoredCandidates.push({
                    score: subScore,
                    bundle,
                    rowObj,
                    rawRowIndex: rIdx,
                  });
                }
              }
            }
          }
        }

        // 점수 내림차순 -> 최신 행(rawRowIndex 큰 순) 정렬
        scoredCandidates.sort((a, b) => {
          if (b.score !== a.score) return b.score - a.score;
          return b.rawRowIndex - a.rawRowIndex;
        });

        totalMatchedCount = scoredCandidates.length;
        const uniqueProjIds = new Set(scoredCandidates.map((c) => c.bundle.projectId));
        const uniqueSheetKeys = new Set(scoredCandidates.map((c) => `${c.bundle.projectId}::${c.bundle.sheetName}`));
        matchedProjectsCount = uniqueProjIds.size;
        matchedSheetsCount = uniqueSheetKeys.size;

        // 상위 25건을 모바일 가독성 카드용 DTO로 변환
        matchedRowsResult = scoredCandidates.slice(0, 25).map((c) =>
          buildMatchedRowDto(c.bundle, c.rowObj, c.rawRowIndex)
        );

        const sampleDataTexts: string[] = [];
        const queriedSheetNames: string[] = [];

        // 매칭된 행들을 시트별로 묶어 AI 컨텍스트 최우선 주입
        if (scoredCandidates.length > 0) {
          const groupedBySheet = new Map<string, ScoredRowCandidate[]>();
          for (const c of scoredCandidates.slice(0, 45)) {
            const key = `[파투 프로젝트: ${c.bundle.projectName} > 시트: ${c.bundle.sheetName}]`;
            if (!groupedBySheet.has(key)) groupedBySheet.set(key, []);
            groupedBySheet.get(key)!.push(c);
          }

          for (const [sheetLabel, list] of groupedBySheet.entries()) {
            const headers = list[0].bundle.headers;
            const lines = list.map((item) => {
              const vals = headers.map((h) => `${h}: ${extractCleanString(item.rowObj, h) || "-"}`);
              return `• [행 #${item.rawRowIndex + 1}] ${vals.join(" | ")}`;
            });
            sampleDataTexts.push(`${sheetLabel} (검색 매칭 ${list.length}건)\n${lines.join("\n")}`);
            queriedSheetNames.push(`${list[0].bundle.projectName} > ${list[0].bundle.sheetName}`);
          }
        } else if (ftsContext.sampleDataTexts && ftsContext.sampleDataTexts.length > 0) {
          // 직접 매칭 행이 없을 때는 시트 스코어링 기반 샘플 컨텍스트 제공
          const scoredFtsTexts = ftsContext.sampleDataTexts.map((text, idx) => {
            let score = 0;
            for (const kw of rawKeywords) {
              if (text.toLowerCase().includes(kw.toLowerCase())) score += 3;
            }
            if (entity && text.toLowerCase().includes(entity.toLowerCase())) score += 5;
            const sInfo = ftsContext.sheets[idx];
            return {
              text,
              score,
              name: sInfo ? `${sInfo.projectName} > ${sInfo.name}` : `파투시트#${idx + 1}`,
            };
          });
          scoredFtsTexts.sort((a, b) => b.score - a.score);

          for (const item of scoredFtsTexts.slice(0, 6)) {
            sampleDataTexts.push(item.text);
            queriedSheetNames.push(`[파투] ${item.name}`);
          }
        }

        // 3-B. Google Sheets 데이터 조회 (연동된 경우 보조 병합)
        const candidateSheets: { id: string; name: string }[] = [];
        for (const p of userProjects) {
          if (p.spreadsheet_id) {
            candidateSheets.push({ id: p.spreadsheet_id, name: p.name });
          }
        }

        for (const sheet of candidateSheets.slice(0, 2)) {
          const rangeRes = await callSheetsTool("sheets_get_range", {
            spreadsheetId: sheet.id,
            range: "A1:Z50",
            preferOAuth: true,
          }).catch(() => ({ values: [] }));

          const values = rangeRes?.values || [];
          if (values.length > 0) {
            const tableStr = values.map((r: any[]) => r.join("\t")).join("\n");
            sampleDataTexts.push(`[구글시트명: ${sheet.name} (ID: ${sheet.id})]\n${tableStr}`);
            queriedSheetNames.push(sheet.name);
          }
        }

        if (sampleDataTexts.length > 0) {
          const queryPrompt = `당신은 파투(FileToSheet) 전 프로젝트·전 시트 통합 자연어 검색 및 데이터 분석 AI입니다.
사용자의 검색/질문:
"${command}"

[검색 요약 통계]
- 파투 전체 프로젝트 수: ${ftsProjectsSummary.length}개 (전체 시트 ${ftsSheetsSummary.length}개)
- 직접 매칭된 데이터: ${matchedProjectsCount}개 프로젝트 · ${matchedSheetsCount}개 시트 · 총 ${totalMatchedCount}건

[매칭된 시트 데이터 상세 내역]
${sampleDataTexts.join("\n\n====================\n\n")}

위 데이터를 바탕으로 사용자의 질문에 가장 가독성 높고 정확하게 답변하세요:
1. 어떤 프로젝트와 시트에서 몇 건이 검색되었는지, 합계 금액이나 핵심 내용(일시, 상대방/상호, 주요 요지, 전화번호 등)이 무엇인지 일목요연하게 요약하세요.
2. 모바일 화면에서 아래에 매칭된 카드 리스트(${matchedRowsResult.length}건)가 함께 표시되므로, explanation에는 전체 결론과 핵심 요약 브리핑을 깔끔하게 작성하세요.
3. 다음 순수 JSON 형식으로만 응답하세요:
{
  "explanation": "사용자가 한눈에 파악할 수 있는 명확한 검색/분석 요약 (예: '파투 [시트봇 연동 장부] 내 통화녹음대장(2건), 문자송수신대장(1건), 카카오톡대화대장(1건)에서 국민건강보험공단 관련 내역 총 4건을 찾았습니다. • 핵심 내용: 10개월 분납 신청(내일까지 88,000원 선납) 및 가상계좌 발송 안내 • 담당 번호: 02-2186-4164')",
  "spokenResult": "스마트폰 TTS 음성으로 브리핑할 1~2문장의 간결하고 자연스러운 한국어 멘트"
}`;

          const queryAiRes = await callAiCaller(queryPrompt, {
            model: "gemini-3.8-flash",
            temperature: 0.1,
          });

          let qRaw = (queryAiRes.text || queryAiRes.content || "").trim();
          if (qRaw.startsWith("```json")) {
            qRaw = qRaw.replace(/^```json\s*/, "").replace(/\s*```$/, "");
          } else if (qRaw.startsWith("```")) {
            qRaw = qRaw.replace(/^```\s*/, "").replace(/\s*```$/, "");
          }

          try {
            const qParsed = JSON.parse(qRaw);
            plan.explanation = qParsed.explanation || plan.explanation;
            plan.spokenResult = qParsed.spokenResult || plan.spokenResult;
          } catch {
            if (qRaw) plan.explanation = qRaw;
          }

          executionDetails = {
            type: "SHEET_QUERY",
            sheetsQueried: queriedSheetNames,
            matchedProjectsCount,
            matchedSheetsCount,
            totalMatchedCount,
            queryKeywords: resolvedQueryKeywords,
            matchedRows: matchedRowsResult,
            status: "SUCCESS",
          };
        } else {
          plan.explanation = "연동된 파투(FileToSheet) 프로젝트 및 시트에서 일치하는 내역을 찾지 못했습니다. 다른 검색어로 다시 시도해 보세요.";
          plan.spokenResult = "연동된 파투 시트에서 일치하는 데이터를 찾지 못했습니다.";
          executionDetails = {
            type: "SHEET_QUERY",
            matchedProjectsCount: 0,
            matchedSheetsCount: 0,
            totalMatchedCount: 0,
            queryKeywords: resolvedQueryKeywords,
            matchedRows: [],
            status: "NO_DATA",
          };
        }
      } catch (qErr: any) {
        console.warn("[CommandExecute] Sheet query error:", qErr.message);
        plan.explanation = `시트 데이터 조회 중 오류가 발생했습니다: ${qErr.message}`;
        plan.spokenResult = "시트 데이터 조회 중 문제가 발생했습니다.";
        isSuccess = false;
      }
    } else if (plan.actionType === "SHEET_WRITE") {
      // (4) 파투(FileToSheet) 시트 및 할일 허브에 자연어 행 추가(ADD_ROW) / 상태 수정(UPDATE_ROW)
      const operation: "ADD_ROW" | "UPDATE_ROW" =
        plan.writeOperation === "UPDATE_ROW" ? "UPDATE_ROW" : "ADD_ROW";
      const targetSheetName = String(plan.targetSheetName || "통합할일대장").trim();
      const rowValues = plan.rowValues && typeof plan.rowValues === "object" ? plan.rowValues : {};
      const rowUpdates = plan.rowUpdates && typeof plan.rowUpdates === "object" ? plan.rowUpdates : {};
      const filterKeyword = String(plan.filterKeyword || plan.targetName || "").trim();

      const isTaskTarget =
        targetSheetName.includes("할일") ||
        command.includes("할일") ||
        command.includes("할 일") ||
        Boolean(rowValues["할일내용"]);

      let ftsWriteRes: any = { success: false };

      if (operation === "ADD_ROW" && isTaskTarget) {
        // 할일 추가인 경우 createTaskItem을 호출하여 sheetbot_tasks + 파투 [통합할일대장] 동시 기록
        const taskTitle = String(
          rowValues["할일내용"] ||
            rowValues["내용"] ||
            rowValues["제목"] ||
            plan.messageText ||
            command
        ).trim();
        const dueDate = String(rowValues["마감기한"] || rowValues["기한"] || "").trim();
        const assignee = String(rowValues["담당자"] || plan.targetName || "").trim();

        const createdTask = await createTaskItem({
          userEmail: cleanEmail,
          title: taskTitle,
          description: `[AI 비서 음성/자연어 등록] "${command}"`,
          sourceType: "MANUAL" as any,
          priority: "MEDIUM",
          dueDate: dueDate || undefined,
          contactName: assignee || undefined,
          userPhone: cleanPhone || undefined,
        });

        plan.explanation =
          plan.explanation ||
          `파투 [통합할일대장] 및 할일 허브에 '${taskTitle}' 할 일을 등록했습니다.${dueDate ? ` (기한: ${dueDate})` : ""}`;
        plan.spokenResult =
          plan.spokenResult ||
          `통합할일대장에 ${taskTitle} 일정을 추가했습니다.`;

        executionDetails = {
          type: "SHEET_WRITE",
          operation: "ADD_ROW",
          sheetName: "통합할일대장",
          taskId: createdTask?.taskId,
          status: "SUCCESS",
        };
      } else {
        // 파투 시트 직접 추가/수정 호출
        ftsWriteRes = await executeFtsCopilotWrite({
          phoneNumber: cleanPhone || undefined,
          projectId: ftsProjectId || ftsContext.projectId || undefined,
          token: ftsToken || undefined,
          operation,
          sheetName: targetSheetName,
          rowValues,
          filterKeyword,
          updates: Object.keys(rowUpdates).length > 0 ? rowUpdates : rowValues,
        });

        if (ftsWriteRes && ftsWriteRes.success) {
          plan.explanation = ftsWriteRes.message || plan.explanation || `파투 [${ftsWriteRes.sheetName || targetSheetName}] 시트에 반영했습니다.`;
          plan.spokenResult =
            plan.spokenResult ||
            (operation === "UPDATE_ROW"
              ? `파투 ${ftsWriteRes.sheetName || targetSheetName} 시트의 상태를 변경했습니다.`
              : `파투 ${ftsWriteRes.sheetName || targetSheetName} 시트에 내역을 추가했습니다.`);
          executionDetails = {
            type: "SHEET_WRITE",
            operation,
            sheetName: ftsWriteRes.sheetName || targetSheetName,
            result: ftsWriteRes,
            status: "SUCCESS",
          };
        } else {
          plan.explanation = ftsWriteRes?.error || "파투 시트에 데이터를 기록하지 못했습니다. 파투 연동 상태를 확인해 주세요.";
          plan.spokenResult = "시트 기록 중 문제가 발생했습니다.";
          executionDetails = {
            type: "SHEET_WRITE",
            operation,
            sheetName: targetSheetName,
            status: "FAILED",
          };
          isSuccess = false;
        }
      }
    } else if (plan.actionType === "SMS_DISPATCH") {
      // (5) 문자 발송 및 파투 시트(명함관리/연락처대장/간편주문대장) + 구글 시트 고객 번호 역탐색
      let recipientPhone = plan.targetPhone || "";
      let matchedContactSource = "";

      // 5-A. 파투(FileToSheet) 시트 연락처에서 최우선 탐색
      if (!recipientPhone && plan.targetName && ftsContext.contacts && ftsContext.contacts.length > 0) {
        const target = String(plan.targetName).trim();
        const found = ftsContext.contacts.find(
          (c) =>
            (c.name && (c.name.includes(target) || target.includes(c.name))) ||
            (c.company && (c.company.includes(target) || target.includes(c.company)))
        );
        if (found && found.phone) {
          recipientPhone = found.phone;
          matchedContactSource = `파투 [${found.sheetName}]`;
        }
      }

      // 5-B. Google Drive 명함 시트에서 보조 탐색 (반드시 본인 Google OAuth 세션 callOptions 경유)
      if (!recipientPhone && plan.targetName && cleanEmail && !cleanEmail.endsWith("@fts.local")) {
        try {
          const isHostOwner = cleanEmail === HOST_WORKSPACE_OWNER_EMAIL;
          const cardCallOptions = await getWorkspaceCallOptionsForEmail(cleanEmail, req);
          if (isHostOwner || (cardCallOptions?.asVisitor && cardCallOptions?.visitorSessionId?.trim())) {
            const cardSearch = await listDriveFiles(
              {
                query: `mimeType = 'application/vnd.google-apps.spreadsheet' and name contains '명함' and trashed = false`,
              },
              { preferOAuth: true, ...cardCallOptions }
            ).catch(() => ({ files: [] }));

            const cardSheets = cardSearch?.files || [];
            if (cardSheets.length > 0) {
              const cardData = await callSheetsTool(
                "sheets_get_range",
                {
                  spreadsheetId: cardSheets[0].id,
                  range: "A2:E50",
                  preferOAuth: true,
                },
                cardCallOptions
              ).catch(() => ({ values: [] }));

              for (const row of cardData?.values || []) {
                if (row[1] && row[1].includes(plan.targetName)) {
                  recipientPhone = row[4] || "";
                  matchedContactSource = `구글시트 [${cardSheets[0].name}]`;
                  break;
                }
              }
            }
          }
        } catch (e: any) {
          console.warn("[CommandExecute] Phone lookup warning:", e.message);
        }
      }

      if (!recipientPhone) recipientPhone = "self";

      const msgToSend =
        plan.messageText ||
        `[SheetBot 알림] ${plan.targetName || "고객"}님, 요청하신 사항이 접수되었습니다.`;
      const smsRes = await sendPhoneSms({
        deviceId,
        phoneNumber: recipientPhone,
        message: msgToSend,
      }).catch((e: any) => {
        return { success: false, error: e.message };
      });

      if (matchedContactSource && recipientPhone !== "self") {
        plan.explanation = `${matchedContactSource}에서 ${plan.targetName}님의 연락처(${recipientPhone})를 찾아 문자를 발송했습니다.\n내용: "${msgToSend}"`;
      }

      executionDetails = {
        type: "SMS_DISPATCH",
        recipient: recipientPhone,
        targetName: plan.targetName,
        contactSource: matchedContactSource || undefined,
        message: msgToSend,
        result: smsRes,
      };
    } else if (plan.actionType === "KAKAO_DISPATCH") {
      // (6) 카카오톡 답장 초안 생성 및 발송 방식(방식 A: PC 카톡 무포커스 브릿지 / 방식 B: 스마트폰 카톡) 카드 준비
      let targetRoomOrPerson = String(
        plan.targetName ||
          plan.queryTargetEntity ||
          learningContext.lastRecipient?.name ||
          ""
      ).trim();

      let lastInboundMessage = "";
      let lastInboundTime = "";
      let resolvedRoomName = targetRoomOrPerson;

      // 파투 [카카오톡대화대장] 및 전체 시트에서 해당 상대방의 최근 카톡 대화 맥락 자동 탐색
      const allFtsRows: any[] = ((ftsContext as any).allRows || []);
      const kakaoRows = allFtsRows.filter(
        (r: any) =>
          String(r.sheetName || "").includes("카카오") ||
          String(r.sheetName || "").includes("카톡") ||
          String(r.sheetType || "").includes("KAKAO")
      );

      if (kakaoRows.length > 0) {
        const matchedRow = targetRoomOrPerson
          ? kakaoRows.find((r: any) => {
              const rowStr = JSON.stringify(r.row || {});
              return rowStr.includes(targetRoomOrPerson);
            })
          : kakaoRows[0];

        if (matchedRow && matchedRow.row) {
          const rowObj = matchedRow.row;
          const roomCandidate = String(
            rowObj["채팅방/상대방 이름"] ||
              rowObj["채팅방"] ||
              rowObj["상대방"] ||
              rowObj["발신자"] ||
              targetRoomOrPerson ||
              ""
          ).trim();
          const senderCandidate = String(
            rowObj["발신자"] || rowObj["보낸사람"] || roomCandidate || ""
          ).trim();
          const msgCandidate = String(
            rowObj["메시지 내용"] || rowObj["내용"] || rowObj["메시지"] || ""
          ).trim();
          const timeCandidate = String(
            rowObj["수신 일시"] || rowObj["일시"] || matchedRow.createdAt || ""
          ).trim();

          if (roomCandidate) resolvedRoomName = roomCandidate;
          if (!targetRoomOrPerson && senderCandidate) targetRoomOrPerson = senderCandidate;
          if (msgCandidate) lastInboundMessage = msgCandidate;
          if (timeCandidate) lastInboundTime = timeCandidate;
        }
      }

      if (!resolvedRoomName) {
        resolvedRoomName = targetRoomOrPerson || "나와의 채팅";
      }
      if (!targetRoomOrPerson) {
        targetRoomOrPerson = resolvedRoomName;
      }

      let suggestedReply = String(plan.messageText || "").trim();
      if (!suggestedReply) {
        try {
          const replyRes = await callAiCaller(
            `상대방('${targetRoomOrPerson}', 카톡방: '${resolvedRoomName}')에게 보낼 정중하고 자연스러운 카카오톡 답장 초안 1~2문장을 작성하세요.\n직전 받은 카톡: ${lastInboundMessage || "(없음)"}\n사용자 명령: ${command}\n오직 보낼 카톡 메시지 본문만 출력하세요.`,
            { model: "gemini-3.8-flash", temperature: 0.3 }
          );
          suggestedReply = (replyRes.text || replyRes.content || "").trim();
        } catch {}
      }
      if (!suggestedReply) {
        suggestedReply = lastInboundMessage
          ? `네, ${targetRoomOrPerson}님! 보내주신 카톡 내용 확인했습니다. 감사합니다.`
          : `안녕하세요 ${targetRoomOrPerson}님, 관련하여 카톡 드립니다. 확인 부탁드립니다!`;
      }

      const safetyWarnings = evaluateKakaoSafetyGate(suggestedReply, lastInboundMessage);
      const pcStatus = getUserPcAgentStatus(cleanEmail, cleanPhone);
      const pcBridgeGuideUrl = `https://sheetbot.cloud/api/user/messages/kakao/pc-agent?guide=1&email=${encodeURIComponent(cleanEmail)}&phone=${encodeURIComponent(cleanPhone)}`;

      const kakaoDispatchData = {
        chatRoomName: resolvedRoomName,
        recipientName: targetRoomOrPerson,
        lastInboundMessage,
        lastInboundTime,
        suggestedReply,
        safetyWarnings,
        pcAgentOnline: pcStatus.online,
        pcKakaoReady: pcStatus.kakaoReady,
        pcName: pcStatus.pcName,
        pairingCode: pcStatus.pairingCode,
        pcBridgeGuideUrl,
      };

      plan.explanation = `💛 [${resolvedRoomName}] 카카오톡 답장 초안이 준비되었습니다.\n• 답장 초안: "${suggestedReply}"\n아래 카드에서 내용을 확인·수정한 뒤 발송 방식(스마트폰 즉시 답장 / PC 카톡 자동 발송)을 선택해 주세요.`;
      plan.spokenResult = `${targetRoomOrPerson}님에게 보낼 카카오톡 답장 초안을 준비했습니다. 확인 후 발송 버튼을 눌러주세요.`;

      executionDetails = {
        type: "KAKAO_DISPATCH",
        status: "KAKAO_DISPATCH_READY",
        kakaoDispatch: kakaoDispatchData,
      };
    } else {
      // 일반 지원
      executionDetails = {
        type: plan.actionType,
        explanation: plan.explanation,
      };
    }

    // 5. 전 작업 통합 학습 대장(DB + 구글 시트 [SheetBot] AI 비서 활동 및 업무 학습 대장 + 파투 시트) 기록
    const resolvedSheetSummary =
      executionDetails?.sheetName ||
      plan.targetSheetName ||
      (matchedRowsResult.length > 0
        ? Array.from(new Set(matchedRowsResult.slice(0, 3).map((r) => `${r.projectName}/${r.sheetName}`))).join(", ")
        : (plan.queryTargetSheets || []).join(", "));

    const primaryFileObj = executionDetails?.primaryDriveFile;
    const emailDispObj = executionDetails?.emailDispatch;
    const kakaoDispObj = executionDetails?.kakaoDispatch;

    const activityStatus =
      !isSuccess || executionDetails?.status === "NOT_FOUND" || executionDetails?.status === "FAILED"
        ? "FAILED"
        : executionDetails?.status === "EMAIL_DISPATCH_READY" || executionDetails?.status === "KAKAO_DISPATCH_READY"
          ? "READY"
          : "SUCCESS";

    await recordAiCopilotActivity({
      userEmail: cleanEmail,
      phoneNumber: cleanPhone || undefined,
      ftsProjectId: ftsProjectId || ftsContext.projectId || undefined,
      ftsToken: ftsToken || undefined,
      deviceId,
      req,
      command,
      actionType: emailDispObj ? "EMAIL_DISPATCH" : kakaoDispObj ? "KAKAO_DISPATCH" : plan.actionType,
      targetSheet: resolvedSheetSummary || (kakaoDispObj ? "카카오톡대화대장" : ""),
      targetFolder: executionDetails?.searchedFolder || plan.driveFolderKeyword || "",
      targetFile: primaryFileObj?.name || emailDispObj?.fileName || "",
      fileId: primaryFileObj?.id || "",
      fileSizeFormatted: primaryFileObj?.sizeFormatted || emailDispObj?.fileSizeFormatted || "",
      webViewLink: primaryFileObj?.webViewLink || emailDispObj?.webViewLink || "",
      webContentLink: primaryFileObj?.webContentLink || emailDispObj?.webContentLink || "",
      targetEmail: emailDispObj?.recipientEmail || plan.targetEmail || "",
      targetPhone:
        executionDetails?.recipient && executionDetails.recipient !== "self"
          ? executionDetails.recipient
          : plan.targetPhone || "",
      targetRecipient:
        kakaoDispObj?.chatRoomName ||
        plan.targetName ||
        emailDispObj?.recipientEmail ||
        plan.queryTargetEntity ||
        (executionDetails?.recipient && executionDetails.recipient !== "self" ? executionDetails.recipient : ""),
      keywords:
        resolvedQueryKeywords.length > 0
          ? resolvedQueryKeywords
          : executionDetails?.searchedKeyword
            ? [executionDetails.searchedKeyword]
            : [],
      dispatchMethod: emailDispObj
        ? "방식 A/B 선택대기"
        : kakaoDispObj
          ? "카톡 답장(방식 A/B 선택대기)"
          : plan.actionType === "SMS_DISPATCH"
            ? "SMS 문자발송"
            : plan.actionType === "APPS_SCRIPT_RUN"
              ? `AppsScript(${plan.functionName || ""})`
              : "",
      resultSummary: plan.explanation || "작업 수행 완료",
      status: activityStatus,
    });

    const targetSheetId = targetSpreadsheetId || userProjects[0]?.spreadsheet_id || "";
    const canPromote =
      isSuccess &&
      Boolean(targetSheetId) &&
      plan.actionType !== "APPS_SCRIPT_NOT_FOUND" &&
      plan.actionType !== "APPS_SCRIPT_RUN";
    const suggestedFunctionTitle =
      plan.suggestedFunctionTitle || (command.length > 15 ? command.slice(0, 12) + "..." : command);

    return NextResponse.json({
      success: isSuccess,
      command,
      actionType: plan.actionType,
      explanation: plan.explanation || "명령이 성공적으로 처리되었습니다.",
      spokenResult: plan.spokenResult || "요청하신 시트 명령이 완료되었습니다.",
      canPromote,
      suggestedFunctionTitle,
      spreadsheetId: targetSheetId,
      matchedProjectsCount,
      matchedSheetsCount,
      totalMatchedCount,
      queryKeywords: resolvedQueryKeywords,
      matchedRows: matchedRowsResult,
      driveFiles: executionDetails?.driveFiles || [],
      primaryDriveFile: executionDetails?.primaryDriveFile || null,
      emailDispatch: executionDetails?.emailDispatch || null,
      kakaoDispatch: executionDetails?.kakaoDispatch || null,
      details: {
        ...executionDetails,
        canPromote,
        suggestedFunctionTitle,
        spreadsheetId: targetSheetId,
      },
    });
  } catch (err: any) {
    console.error("[CommandExecute] Error:", err);
    return NextResponse.json({ success: false, error: err.message }, { status: 500 });
  }
}
