export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { getCurrentUserEmail } from "@/lib/auth";
import { queryTable } from "@/lib/egdesk-helpers";
import { setupDatabase } from "@/lib/setup-db";
import { getUserCopilotLearningContext } from "@/lib/ai-copilot-learning";

export interface GasFunctionMeta {
  functionName: string;
  title: string;
  description: string;
  example: string;
  projectName: string;
  spreadsheetId: string;
  scriptId: string;
}

export interface CommandSuggestion {
  id: string;
  type: "APPS_SCRIPT" | "SHEET_QUERY" | "SMS_DISPATCH";
  label: string;
  command: string;
  description?: string;
  functionName?: string;
  projectName?: string;
}

/**
 * 스크립트 코드 및 features 메타데이터에서 실행 가능한 함수 목록 추출
 */
function extractGasFunctions(
  scriptCode: string,
  featuresRaw: string,
  projectName: string,
  spreadsheetId: string,
  scriptId: string
): GasFunctionMeta[] {
  const result: GasFunctionMeta[] = [];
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

  // 1. features JSON 파싱
  try {
    const features = JSON.parse(featuresRaw || "[]");
    if (Array.isArray(features)) {
      for (const f of features) {
        if (typeof f === "object" && f && (f.functionName || f.name)) {
          const fn = f.functionName || f.name;
          if (!systemIgnore.has(fn)) {
            result.push({
              functionName: fn,
              title: f.title || f.label || fn,
              description: f.description || `${projectName} 자동화 스크립트`,
              example: f.example || `${projectName}의 ${f.title || fn} 실행해줘`,
              projectName,
              spreadsheetId,
              scriptId,
            });
          }
        }
      }
    }
  } catch {}

  // 2. scriptCode에서 정규식으로 함수 선언 추출
  if (scriptCode) {
    const funcRegex = /(?:\/\*\*([\s\S]*?)\*\/\s*)?function\s+([a-zA-Z0-9_]+)\s*\(([^)]*)\)/g;
    let match: RegExpExecArray | null;
    while ((match = funcRegex.exec(scriptCode)) !== null) {
      const comment = match[1] || "";
      const fnName = match[2];

      if (systemIgnore.has(fnName)) continue;
      if (result.some((r) => r.functionName === fnName)) continue;

      let desc = "";
      if (comment) {
        const cleanLines = comment
          .split("\n")
          .map((l) => l.replace(/^\s*\*\s?/, "").trim())
          .filter(Boolean);
        desc = cleanLines.find((l) => !l.startsWith("@")) || "";
      }
      if (!desc) {
        desc = `${fnName} 스크립트 실행`;
      }

      result.push({
        functionName: fnName,
        title: desc.length > 20 ? desc.slice(0, 18) + "..." : desc,
        description: desc,
        example: `${projectName}의 ${desc} 실행해줘`,
        projectName,
        spreadsheetId,
        scriptId,
      });
    }
  }

  return result;
}

/**
 * GET /api/user/commands/capabilities
 * 사용자의 연동 대장 및 주입된 Apps Script를 분석하여
 * 말로 실행 가능한 추천 명령 칩(Chips) 및 함수 매니페스트 목록을 반환
 */
export async function GET(req: NextRequest) {
  try {
    await setupDatabase();

    const sessionEmail = await getCurrentUserEmail(req).catch(() => null);
    const headerEmail = req.headers.get("x-sheetbot-user-email");
    const queryEmail = req.nextUrl.searchParams.get("userEmail");

    const userEmail = (queryEmail && queryEmail.includes("@"))
      ? queryEmail.toLowerCase().trim()
      : (sessionEmail || (headerEmail && headerEmail.includes("@") ? headerEmail.toLowerCase().trim() : ""));

    if (!userEmail) {
      return NextResponse.json({ success: false, error: "로그인이 필요합니다." }, { status: 401 });
    }

    const cleanEmail = userEmail.toLowerCase().trim();

    // [파투 시트 전용화] 구글 시트 프로젝트/Apps Script DB 조회 배제 — 사용자 학습 이력 + 파투 시트 추천 칩만 즉시 반환
    const functions: GasFunctionMeta[] = [];
    const suggestions: CommandSuggestion[] = [];
    const learningContext = await getUserCopilotLearningContext(cleanEmail, 25);

    // (0) 사용자의 실제 활동 학습 데이터를 기반으로 동적 생성된 맞춤형 추천 칩
    for (const learned of learningContext.personalizedSuggestions) {
      if (learned.type === "APPS_SCRIPT") continue;
      if (!suggestions.some((s) => s.command === learned.command)) {
        suggestions.push(learned);
      }
    }

    // (A) 파투 시트 통합 조회/집계 추천 칩
    suggestions.push({
      id: "query_today_count",
      type: "SHEET_QUERY",
      label: "📊 오늘 등록 건수",
      command: "오늘 시트에 새로 등록된 내역 몇 건인지 알려줘",
      description: "오늘 날짜 기준으로 파투 시트에 신규 추가된 내역 요약",
    });

    suggestions.push({
      id: "query_recent_sms",
      type: "SHEET_QUERY",
      label: "📱 최근 문자 확인",
      command: "최근 수신된 문자 대장에서 최신 3건 알려줘",
      description: "파투 문자송수신대장의 최근 3건 내역 요약 브리핑",
    });

    suggestions.push({
      id: "query_unpaid_list",
      type: "SHEET_QUERY",
      label: "📢 미결재 내역 확인",
      command: "파투에서 승인 대기중인 미결재 내역 찾아줘",
      description: "파투 시트에서 결재 대기 중인 항목 즉시 조회",
    });

    return NextResponse.json({
      success: true,
      userEmail: cleanEmail,
      totalProjects: 0,
      suggestions,
      functions,
    });
  } catch (err: any) {
    console.error("[CommandCapabilities] Error:", err);
    return NextResponse.json({ success: false, error: err.message }, { status: 500 });
  }
}
