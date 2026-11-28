/**
 * 🛠️ AI 비서 명령 실행(commands/execute) 공통 DTO · MCP/Drive 파서 · GAS 함수 추출 헬퍼
 */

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

export interface AvailableGasFunction {
  projectName: string;
  spreadsheetId: string;
  scriptId: string;
  functionName: string;
  title: string;
  description: string;
}

export function parseMcpToolResultJson(rawBody: string): any {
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

export function parseDriveToolFiles(res: any): any[] {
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

export function extractCleanString(obj: Record<string, any>, key: string): string {
  const val = obj?.[key];
  if (val === null || val === undefined) return "";
  const str = String(val).trim();
  if (!str || str.toLowerCase() === "null" || str.toLowerCase() === "undefined") return "";
  return str;
}

/**
 * 프로젝트 코드 및 features 메타데이터에서 실제 실행 가능한 Apps Script 함수 목록 추출
 */
export function extractAvailableFunctions(projects: any[], schedules: any[]): AvailableGasFunction[] {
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
