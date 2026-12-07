export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { getCurrentUserEmail } from "@/lib/auth";
import {
  callAiCaller,
  sendPhoneSms,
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
import {
  type LocalFileCandidate,
  enqueueAndAwaitPcActionJob,
  enqueueAndAwaitPcFileSearchJob,
  getUserPcAgentStatus,
  getUserPcKakaoRooms,
  rememberPendingKakaoAttachment,
} from "@/lib/kakao-pc-relay-store";
import {
  type DriveFileItemDto,
  extractCleanString,
  parseDriveToolFiles,
} from "@/lib/commands/command-helpers";
import {
  type FtsMatchedRowDto,
  type FtsSheetBundle,
  buildMatchedRowDto,
  executeFtsCopilotWrite,
  fetchFtsCopilotContext,
} from "@/lib/commands/fts-copilot-bridge";

// 기존 외부 import 100% 하위 호환 Re-export
export type { DriveFileItemDto, FtsSheetBundle, FtsMatchedRowDto };

// ⚡ 초고속 경량 모델 (Thinking 지연 없이 0.8~2초 응답)
const FAST_COPILOT_MODEL = "gemini-3.5-flash-lite";

/**
 * AI Caller 2중 언래핑 안전 추출 헬퍼
 * ({ content: "실제응답" } 래퍼 + 마크다운 코드블록 안전 제거)
 */
function unwrapAiCallerText(aiRes: any): string {
  const candidate = String(aiRes?.text || aiRes?.content || "").trim();
  if (!candidate) return "";
  let unwrapped = candidate;
  try {
    const outer = JSON.parse(candidate);
    if (outer && typeof outer === "object" && typeof outer.content === "string") {
      unwrapped = outer.content.trim();
    }
  } catch {
    // 일반 텍스트 또는 JSON 본문 그대로 사용
  }
  return unwrapped
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/, "")
    .replace(/\s*```$/, "")
    .trim();
}

function unwrapAiCallerJson(aiRes: any): any | null {
  const raw = unwrapAiCallerText(aiRes);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    const jsonMatch = raw.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      try {
        return JSON.parse(jsonMatch[0]);
      } catch {}
    }
  }
  return null;
}

/**
 * ⚡ 규칙 기반 Fast-Path 의도 판별기 (0ms)
 * - 단순 파투 시트 조회/검색/집계 요청은 1차 LLM(planningPrompt) 호출을 완전히 생략하여 5~10초 단축
 * - 드라이브/PC 파일 탐색, 이메일/문자/카톡 발송, 시트 쓰기/할일 등록, 지시어 맥락 참조는 LLM 플래너로 위임
 */
function tryBuildFastSheetQueryPlan(command: string): any | null {
  const cmd = command.trim();
  if (!cmd) return null;

  // LLM 의도 분석이 꼭 필요한 작업 유형은 Fast-Path 제외
  const needsPlannerRegex = new RegExp(
    [
      "[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}", // 이메일 주소 포함
      "(드라이브|노트북|내\\s*pc|pc\\s*폴더|폴더에서|파일\\s*(찾|보여|보내|전송|열어|요약))", // 드라이브/PC 파일 액션
      "(카톡|카카오톡).*(보내|답장|전송|회신|톡해)", // 카톡 발송
      "(문자|메시지).*(보내|발송|전송|회신)", // 문자 발송
      "(이메일|메일).*(보내|발송|전송)", // 이메일 발송
      "(추가해|등록해|기록해|저장해|입력해|기입해|수정해|변경해|바꿔|완료\\s*처리|승인\\s*처리|보류\\s*처리|반려\\s*처리|삭제해)", // 시트 쓰기/수정
      "(방금|아까|그\\s*파일|이\\s*파일|찾아온|저번에\\s*찾은)", // 학습 메모리 문맥 치환 필요
    ].join("|"),
    "i"
  );
  if (needsPlannerRegex.test(cmd)) {
    return null;
  }

  const lower = cmd.toLowerCase();

  // 날짜 힌트 추출
  let queryDateHint = "";
  if (lower.includes("오늘")) queryDateHint = "TODAY";
  else if (lower.includes("어제")) queryDateHint = "YESTERDAY";
  else if (lower.includes("이번 달") || lower.includes("이번달")) queryDateHint = "THIS_MONTH";
  else {
    const ymMatch = cmd.match(/(20\d{2})[-./년\s]+(\d{1,2})/);
    if (ymMatch) {
      queryDateHint = `${ymMatch[1]}-${ymMatch[2].padStart(2, "0")}`;
    }
  }

  // 결재 상태 힌트 추출
  let queryApprovalStatus = "";
  if (/미결재|대기중|결재\s*대기|승인\s*대기/.test(cmd)) queryApprovalStatus = "PENDING";
  else if (/승인된|승인\s*완료/.test(cmd)) queryApprovalStatus = "APPROVED";
  else if (/보류/.test(cmd)) queryApprovalStatus = "HELD";
  else if (/반려/.test(cmd)) queryApprovalStatus = "REJECTED";

  // 대상 시트 힌트 추출
  const queryTargetSheets: string[] = [];
  if (/통화|녹음/.test(cmd)) queryTargetSheets.push("통화녹음대장");
  if (/문자/.test(cmd)) queryTargetSheets.push("문자송수신대장");
  if (/카톡|카카오/.test(cmd)) queryTargetSheets.push("카카오톡대화대장");
  if (/이메일|메일/.test(cmd)) queryTargetSheets.push("이메일수신대장");
  if (/영수증|지출|식대/.test(cmd)) queryTargetSheets.push("영수증대장");
  if (/명함/.test(cmd)) queryTargetSheets.push("명함관리");
  if (/연락처|전화번호/.test(cmd)) queryTargetSheets.push("연락처대장");
  if (/할일|할\s*일/.test(cmd)) queryTargetSheets.push("통합할일대장");
  if (/입금|결제|계좌|카드/.test(cmd)) queryTargetSheets.push("결제입금내역");
  if (/견적/.test(cmd)) queryTargetSheets.push("견적서발행대장");
  if (/주문/.test(cmd)) queryTargetSheets.push("간편주문대장");
  if (/회의록|회의/.test(cmd)) queryTargetSheets.push("회의록대장");
  if (/부재중/.test(cmd)) queryTargetSheets.push("부재중전화대장");

  // 핵심 키워드 추출 (일반 서술어/조사/시트일반명/결재·날짜 수식어 제거)
  const fastStopWords = new Set([
    "파투", "파일투시트", "시트", "프로젝트", "대장", "장부", "내역", "목록", "리스트",
    "찾아줘", "보여줘", "알려줘", "검색해줘", "검색", "조회해줘", "조회", "확인해줘", "확인",
    "전체", "모두", "다", "관련", "최근", "최신", "오늘", "어제", "이번달", "이번", "달",
    "새로", "등록된", "들어온", "건수", "금액", "합계", "합계금액", "지출내역", "얼마", "몇건", "몇", "중요",
    "미결재", "대기중", "대기중인", "대기", "승인", "승인된", "승인완료", "보류", "보류된", "반려", "반려된", "결재", "결재대기",
    "통화녹음", "통화녹음과", "문자에서", "영수증", "지출", "명함관리", "명함관리와", "연락처", "연락처에서", "거래처", "거래처명",
    "통화", "녹음", "문자", "카톡", "카카오톡", "이메일", "메일", "명함", "할일", "요약", "해줘",
  ]);

  const cleaned = cmd.replace(
    /(승인\s*대기\s*중인?|결재\s*대기\s*중인?|미결재|대기\s*중인?|승인\s*완료|찾아서|찾아줘|보여줘|알려줘|검색해줘|조회해줘|확인해줘|요약해줘|정리해줘|알려주세요|보여주세요|찾아주세요|에서|관련된|관련|내역과|내역|목록|시트|파투|파일투시트)/g,
    " "
  );
  const queryKeywords: string[] = [];
  for (const rawTok of cleaned.split(/[\s,·/()?!]+/)) {
    const tok = rawTok
      .trim()
      .replace(/(은|는|이|가|을|를|의|에|로|으로|랑|하고|과|와|도|만)$/, "");
    if (tok.length >= 2 && !fastStopWords.has(tok) && !queryKeywords.includes(tok)) {
      queryKeywords.push(tok);
    }
  }

  return {
    actionType: "SHEET_QUERY",
    fastPath: true,
    queryKeywords,
    queryTargetEntity: queryKeywords[0] || "",
    queryTargetProjects: [],
    queryTargetSheets,
    queryApprovalStatus,
    queryDateHint,
    queryMetric: "파투 시트 통합 검색 및 요약",
    explanation: "",
    spokenResult: "",
  };
}

/**
 * POST /api/user/commands/execute
 * 스마트폰 시트봇 에이전트(음성/텍스트) 자연어 명령 초고속 실행 API
 * - [파투 시트 전용화] 구글 시트/Apps Script 조회를 배제하고 파투(FileToSheet) 전 프로젝트·시트만 초고속 탐색
 * - [드라이브 파일 유지] PC/구글 드라이브 파일 탐색 및 이메일/스마트폰 전송(DRIVE_FILE_ACTION)은 그대로 유지
 * - [Fast-Path + 경량 모델] 단순 조회는 1차 LLM 호출 생략(0ms), 요약은 gemini-3.5-flash-lite 적용
 */
export async function POST(req: NextRequest) {
  const startedAtMs = Date.now();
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
          model: FAST_COPILOT_MODEL,
          temperature: 0.1,
          maxOutputTokens: 700,
        });

        const fuParsed = unwrapAiCallerJson(fuAiRes);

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

    // 1. 파투(FileToSheet) 시트 컨텍스트(30초 TTL 캐시)와 AI 학습 메모리(인메모리 우선)만 초고속 병렬 조회
    //    (구글 시트 프로젝트/Apps Script DB 조회 완전 배제)
    const [ftsContext, learningContext] = await Promise.all([
      fetchFtsCopilotContext({
        phoneNumber: cleanPhone || undefined,
        projectId: ftsProjectId || undefined,
        token: ftsToken || undefined,
      }),
      getUserCopilotLearningContext(cleanEmail, 25),
    ]);

    const ftsProjectsSummary = ftsContext.projectsSummary || [];
    const ftsSheetsSummary = (ftsContext.sheets || []).map((s) => ({
      projectId: s.projectId,
      projectName: s.projectName,
      sheetName: s.name,
      headers: s.headers,
      rowCount: s.rowCount,
    }));

    // 2. 규칙 기반 Fast-Path 의도 판별 (단순 파투 시트 조회는 1차 LLM 호출 0ms 생략)
    let plan: any = tryBuildFastSheetQueryPlan(command);
    const usedFastPath = Boolean(plan);

    if (!plan) {
      // 3. 경량 초고속 모델(gemini-3.5-flash-lite)로 파투 시트 + 드라이브 파일 + 발송 의도 분석
      const planningPrompt = `당신은 파투(FileToSheet) 전 프로젝트·전 시트 자연어 통합 검색 및 드라이브 파일/스마트폰 자동화 초고속 AI 비서입니다.
사용자(${cleanEmail})가 스마트폰에서 다음 자연어 명령을 입력했습니다:
"${command}"

[1-1] 파투(FileToSheet) 프로젝트 목록 (${ftsProjectsSummary.length}개):
${JSON.stringify(ftsProjectsSummary)}

[1-2] 파투(FileToSheet) 시트 목록 (${ftsSheetsSummary.length}개):
${JSON.stringify(ftsSheetsSummary)}

[1-3] 사용자 개인 업무 학습 메모리:
${learningContext.promptContextText}

위 입력을 분석하여 순수 JSON으로만 응답하세요 (마크다운 코드블록 금지):
{
  "actionType": "SHEET_QUERY" | "SHEET_WRITE" | "SMS_DISPATCH" | "KAKAO_DISPATCH" | "DRIVE_FILE_ACTION" | "PC_HEALTH" | "READ_KAKAO_ROOM" | "READ_LOCAL_DOC" | "ZIP_AND_SEND" | "CONVERT_TO_PDF" | "WATCH_FOLDER" | "SCHEDULED_KAKAO" | "BATCH_KAKAO_SEND" | "GENERAL_ASSIST",
  "targetName": "고객명, 카카오톡 대화방명 또는 대상자",
  "targetPhone": "전화번호",
  "targetEmail": "수신자 이메일 주소",
  "messageText": "발송할 문자/카카오톡 답장 내용",
  "driveFileKeyword": "드라이브/PC에서 찾을 파일명 키워드",
  "driveFolderKeyword": "특정 폴더명 (없으면 '')",
  "driveOperation": "FETCH | SUMMARIZE | SEND_SMS | SEND_EMAIL | SEND_KAKAO",
  "queryKeywords": ["파투 시트 검색 핵심 명사/유의어 (서술어 제외)"],
  "queryTargetEntity": "핵심 검색 인물/기관/상호명 (없으면 '')",
  "queryTargetProjects": ["특정 프로젝트명 (전체면 [])"],
  "queryTargetSheets": ["매칭 시트명 배열 (전체면 [])"],
  "queryApprovalStatus": "PENDING | APPROVED | HELD | REJECTED | ''",
  "queryDateHint": "TODAY | YESTERDAY | THIS_MONTH | YYYY-MM | MM/DD | ''",
  "writeOperation": "ADD_ROW | UPDATE_ROW",
  "targetSheetName": "기록/수정할 파투 시트명 (예: '통합할일대장', '영수증대장', '명함관리')",
  "rowValues": {},
  "filterKeyword": "수정할 행 검색어",
  "rowUpdates": {},
  "explanation": "작업 요약",
  "spokenResult": "TTS용 1~2문장 요약"
}

규칙:
- 대명사('방금 찾아온 파일', '이 파일', '아까 조회한 거래처')는 [1-3] 학습 메모리에서 구체적 파일명/폴더명/이메일/키워드로 자동 치환.
- 파일/이미지/문서를 이메일로 보내달라는 요청은 반드시 DRIVE_FILE_ACTION + SEND_EMAIL + targetEmail.
- 내 PC나 드라이브에서 파일/이미지/문서를 찾아 카카오톡으로 보내달라는 요청은 반드시 actionType="KAKAO_DISPATCH", driveOperation="SEND_KAKAO", driveFileKeyword="찾을 파일명/키워드", targetName="순수 상대방/대화방명('카톡'/'카톡방'/'님' 접미어 제거, 예: '조현화카톡' -> '조현화')"으로 설정하고, messageText는 파일을 찾지 못했다는 사과문 대신 실제 파일 전달용 정중한 인사 문구로 작성.
- 사용자가 이메일/메일 발송을 명시하지 않은 단순 파일 조회("찾아서 보여줘")에서는 반드시 driveOperation="FETCH", targetEmail=""로 설정.
- PC 폴더/구글 드라이브 파일 찾기/보여주기/요약은 반드시 DRIVE_FILE_ACTION.
- 카톡 보내기/답장은 KAKAO_DISPATCH(특정 상대방 이름이 없으면 targetName="", 이름 뒤 '카톡'/'카톡방'/'님' 제거), 문자 발송은 SMS_DISPATCH, 할일 추가/상태 변경은 SHEET_WRITE.
- 내 PC 상태·디스크 용량·프린터 목록·카톡 브리지 연결 상태 확인 요청은 actionType="PC_HEALTH".
- 특정 카톡방의 최근 대화를 읽어 요약/정리해달라는 요청("조현화 방 대화 요약해줘", "OO 카톡 최근 내용 정리해줘")은 actionType="READ_KAKAO_ROOM", targetName="순수 대화방/상대방명".
- 내 PC에 있는 엑셀/CSV/텍스트 파일 내용을 읽고 분석·질의하는 요청("내 PC 은행거래내역.xlsx에서 잔액 알려줘")은 actionType="READ_LOCAL_DOC", driveFileKeyword="파일명/키워드".
- 내 PC의 여러 파일을 ZIP으로 압축해서 카톡으로 보내달라는 요청은 actionType="ZIP_AND_SEND", driveFileKeyword="파일 키워드", targetName="순수 대화방/상대방명".
- 내 PC의 엑셀/워드/HTML 파일을 PDF로 변환해 저장하거나 카톡으로 보내달라는 요청은 actionType="CONVERT_TO_PDF", driveFileKeyword="파일명/키워드", targetName="카톡방명(없으면 '')".
- 내 PC 스캔/특정 폴더 감시 등록·해제·목록 조회 요청은 actionType="WATCH_FOLDER", driveFolderKeyword="폴더 경로(목록 조회면 '')".
- 특정 미래 시각에 카톡 예약 발송/예약 목록 조회/예약 취소 요청("내일 오전 9시에 조현화한테 카톡 예약해줘", "카톡 예약 목록 보여줘")은 actionType="SCHEDULED_KAKAO", targetName="순수 대화방/상대방명", messageText="보낼 문구", driveFileKeyword="첨부 파일명(없으면 '')".
- 여러 대화방(2곳 이상)에 같은 내용으로 카톡 일괄 발송 요청은 actionType="BATCH_KAKAO_SEND", targetName="쉼표로 구분된 방 목록", messageText="보낼 문구".
- 모든 시트 검색·조회는 SHEET_QUERY (파투 시트 전용).`;

      const aiRes = await callAiCaller(planningPrompt, {
        model: FAST_COPILOT_MODEL,
        temperature: 0.1,
        maxOutputTokens: 700,
      });

      const parsedPlan = unwrapAiCallerJson(aiRes);
      if (parsedPlan && typeof parsedPlan === "object") {
        plan = parsedPlan;
      } else {
        plan = {
          actionType: "SHEET_QUERY",
          queryKeywords: command
            .replace(/(찾아줘|보여줘|알려줘|검색해줘|검색|조회해줘|조회|내역|관련|에서|파투|시트)/g, " ")
            .split(/\s+/)
            .map((w) => w.trim())
            .filter((w) => w.length >= 2),
          explanation: unwrapAiCallerText(aiRes),
          spokenResult: "명령을 분석하여 처리를 완료했습니다.",
        };
      }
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

    // 4. 의도별 실제 작업 실행 (모바일 AI 비서는 파투 시트 전용 — 구글 시트/Apps Script 실행 배제)
    if (
      plan.actionType === "APPS_SCRIPT_RUN" ||
      plan.actionType === "APPS_SCRIPT_NOT_FOUND" ||
      plan.actionType === "GENERAL_ASSIST"
    ) {
      if ((ftsContext.sheetBundles && ftsContext.sheetBundles.length > 0) || ftsContext.sampleDataTexts.length > 0) {
        plan.actionType = "SHEET_QUERY";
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

        // 안전한 드라이브 호출 헬퍼 (4.5초 타임아웃 가드 + 타임아웃 시 중복 대기 차단)
        let driveTimedOut = false;
        const withTimeout = <T,>(p: Promise<T>, ms: number): Promise<T> =>
          Promise.race([
            p,
            new Promise<T>((_, reject) =>
              setTimeout(() => reject(new Error(`Drive timeout (${ms}ms)`)), ms)
            ),
          ]);

        const searchDrive = async (q: string, size = 10): Promise<any[]> => {
          if (driveTimedOut) return [];
          try {
            const r1 = await withTimeout(
              callDriveTool("drive_list_files", { query: q, pageSize: size }),
              4500
            );
            return parseDriveToolFiles(r1);
          } catch (e1: any) {
            const msg = String(e1?.message || "");
            console.warn("[DriveAction] callDriveTool error:", msg);
            if (msg.includes("Drive timeout")) {
              driveTimedOut = true;
              return [];
            }
          }
          try {
            const r2 = await withTimeout(
              callVisitorWorkspaceTool("drive", "drive_list_files", { query: q, pageSize: size }),
              4500
            );
            return parseDriveToolFiles(r2);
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
          } else if (
            operation === "SEND_EMAIL" ||
            (command.includes("@") && /(보내|전송|메일)/.test(command)) ||
            (/(이메일|메일)/.test(command) && /(보내|전송|발송)/.test(command))
          ) {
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

        // 매칭된 행들을 시트별로 묶어 AI 컨텍스트 최우선 주입 (상위 20건, 유효 컬럼 위주로 압축해 LLM 지연 최소화)
        if (scoredCandidates.length > 0) {
          const groupedBySheet = new Map<string, ScoredRowCandidate[]>();
          for (const c of scoredCandidates.slice(0, 20)) {
            const key = `[파투: ${c.bundle.projectName} > ${c.bundle.sheetName}]`;
            if (!groupedBySheet.has(key)) groupedBySheet.set(key, []);
            groupedBySheet.get(key)!.push(c);
          }

          for (const [sheetLabel, list] of groupedBySheet.entries()) {
            const headers = list[0].bundle.headers;
            const lines = list.map((item) => {
              const vals = headers
                .map((h) => {
                  const v = extractCleanString(item.rowObj, h);
                  if (!v || v === "-") return "";
                  return `${h}:${v.length > 120 ? v.slice(0, 118) + "…" : v}`;
                })
                .filter(Boolean);
              return `• [#${item.rawRowIndex + 1}] ${vals.join(" | ")}`;
            });
            sampleDataTexts.push(`${sheetLabel} (${list.length}건)\n${lines.join("\n")}`);
            queriedSheetNames.push(`${list[0].bundle.projectName} > ${list[0].bundle.sheetName}`);
          }
        } else if (ftsContext.sampleDataTexts && ftsContext.sampleDataTexts.length > 0) {
          // 직접 매칭 행이 없을 때는 시트 스코어링 기반 샘플 컨텍스트 제공 (상위 4개 시트로 압축)
          const scoredFtsTexts = ftsContext.sampleDataTexts.map((text, idx) => {
            let score = 0;
            for (const kw of rawKeywords) {
              if (text.toLowerCase().includes(kw.toLowerCase())) score += 3;
            }
            if (entity && text.toLowerCase().includes(entity.toLowerCase())) score += 5;
            const sInfo = ftsContext.sheets[idx];
            return {
              text: text.slice(0, 2500),
              score,
              name: sInfo ? `${sInfo.projectName} > ${sInfo.name}` : `파투시트#${idx + 1}`,
            };
          });
          scoredFtsTexts.sort((a, b) => b.score - a.score);

          for (const item of scoredFtsTexts.slice(0, 4)) {
            sampleDataTexts.push(item.text);
            queriedSheetNames.push(`[파투] ${item.name}`);
          }
        }

        // [파투 전용화] 구글 시트 API 직렬 조회 제거 — 파투 시트 데이터로만 즉시 초고속 요약

        if (sampleDataTexts.length > 0) {
          const queryPrompt = `당신은 파투(FileToSheet) 통합 검색 AI 비서입니다.
사용자 질문: "${command}"
검색 통계: 파투 ${ftsProjectsSummary.length}개 프로젝트(${ftsSheetsSummary.length}개 시트) 중 ${matchedProjectsCount}개 프로젝트·${matchedSheetsCount}개 시트·총 ${totalMatchedCount}건 매칭

[매칭 데이터]
${sampleDataTexts.join("\n\n---\n\n")}

지침:
1. 출처 시트별 건수, 금액 합계(있으면), 일시/상대방/핵심요지/전화번호를 간결하고 가독성 높게 요약하세요.
2. 아래 순수 JSON으로만 응답하세요 (마크다운 코드블록 금지):
{
  "explanation": "핵심 결론 및 불릿 포인트 요약",
  "spokenResult": "TTS 음성 브리핑용 자연스러운 1~2문장"
}`;

          const queryAiRes = await callAiCaller(queryPrompt, {
            model: FAST_COPILOT_MODEL,
            temperature: 0.1,
            maxOutputTokens: 600,
          });

          const qParsed = unwrapAiCallerJson(queryAiRes);
          if (qParsed && typeof qParsed === "object") {
            plan.explanation = qParsed.explanation || plan.explanation;
            plan.spokenResult = qParsed.spokenResult || plan.spokenResult;
          } else {
            const fallbackText = unwrapAiCallerText(queryAiRes);
            if (fallbackText) plan.explanation = fallbackText;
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

      // 5-A. 파투(FileToSheet) 시트 연락처에서만 즉시 탐색 (구글 드라이브 명함 시트 역탐색 배제)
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
    } else if (
      plan.actionType === "KAKAO_DISPATCH" ||
      (plan.actionType === "DRIVE_FILE_ACTION" && plan.driveOperation === "SEND_KAKAO")
    ) {
      // (6) 카카오톡 답장 초안 생성 + AI 기반 내 PC/드라이브 파일 검색·선정 및 발송 카드 준비
      const genericRoomPattern = /^(최근|최근\s*대화방|최근\s*카톡방?|방금|상대방|대화방|카톡방|카카오톡|없음)$/i;
      const cleanRoomSuffix = (raw: string) =>
        raw
          .replace(/(?:카카오톡방|카카오톡|카톡방|카톡|대화방|톡방)(?:으로|에|한테)?$/i, "")
          .replace(/\s*님$/i, "")
          .trim();

      let targetRoomOrPerson = cleanRoomSuffix(
        String(plan.targetName || plan.queryTargetEntity || "").trim()
      );
      if (genericRoomPattern.test(targetRoomOrPerson)) {
        targetRoomOrPerson = "";
      }
      if (!targetRoomOrPerson && !/(최근|방금)/.test(command)) {
        targetRoomOrPerson = cleanRoomSuffix(String(learningContext.lastRecipient?.name || "").trim());
      }

      let lastInboundMessage = "";
      let lastInboundTime = "";
      let resolvedRoomName = targetRoomOrPerson;

      // 파투 [카카오톡대화대장] 시트 번들에서 해당 상대방의 최근 카톡 대화 맥락 자동 탐색
      const kakaoBundles = (ftsContext.sheetBundles || []).filter(
        (b) =>
          b.sheetName.includes("카카오") ||
          b.sheetName.includes("카톡")
      );
      const kakaoRows: Array<{ row: Record<string, any> }> = [];
      for (const b of kakaoBundles) {
        for (let i = b.rows.length - 1; i >= 0; i--) {
          kakaoRows.push({ row: b.rows[i] });
        }
      }

      if (kakaoRows.length > 0) {
        const isOutboundOrSystemRow = (rowObj: Record<string, any>) => {
          const senderField = String(rowObj["채팅방/발신자"] || rowObj["발신자"] || "");
          const msgField = String(rowObj["메시지내용"] || rowObj["메시지 내용"] || rowObj["내용"] || "");
          return (
            senderField.includes("📤") ||
            senderField.includes("나 ➔") ||
            msgField.includes("시트봇 모바일 에이전트") ||
            msgField.includes("자동 발송 완료")
          );
        };
        const matchedRow = targetRoomOrPerson
          ? kakaoRows.find((r) => !isOutboundOrSystemRow(r.row || {}) && JSON.stringify(r.row || {}).includes(targetRoomOrPerson)) ||
            kakaoRows.find((r) => JSON.stringify(r.row || {}).includes(targetRoomOrPerson))
          : kakaoRows.find((r) => !isOutboundOrSystemRow(r.row || {})) || kakaoRows[0];

        if (matchedRow && matchedRow.row) {
          const rowObj = matchedRow.row;
          const roomCandidate = String(
            rowObj["채팅방/발신자"] ||
              rowObj["채팅방/상대방 이름"] ||
              rowObj["채팅방"] ||
              rowObj["상대방"] ||
              rowObj["발신자"] ||
              targetRoomOrPerson ||
              ""
          )
            .replace(/^📤\s*\[?나\s*➔\s*/i, "")
            .replace(/\]$/, "")
            .trim();
          const senderCandidate = String(
            rowObj["발신자"] || rowObj["보낸사람"] || roomCandidate || ""
          ).trim();
          const rawMsgCandidate = String(
            rowObj["메시지내용"] || rowObj["메시지 내용"] || rowObj["내용"] || rowObj["메시지"] || ""
          ).trim();
          // 시스템 자동 연결 태그 및 발신 시스템 로그 제거
          const msgCandidate = isOutboundOrSystemRow(rowObj)
            ? ""
            : rawMsgCandidate.replace(/\s*🔗\s*\[[^\]]*자동\s*연결\]/g, "").trim();
          const timeCandidate = String(
            rowObj["수신일시"] || rowObj["수신 일시"] || rowObj["일시"] || ""
          ).trim();

          if (roomCandidate) resolvedRoomName = roomCandidate;
          if (!targetRoomOrPerson && senderCandidate) targetRoomOrPerson = senderCandidate;
          if (msgCandidate) lastInboundMessage = msgCandidate;
          if (timeCandidate && msgCandidate) lastInboundTime = timeCandidate;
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
            { model: FAST_COPILOT_MODEL, temperature: 0.3, maxOutputTokens: 200 }
          );
          suggestedReply = unwrapAiCallerText(replyRes);
        } catch {}
      }
      if (!suggestedReply) {
        suggestedReply = lastInboundMessage
          ? `네, ${targetRoomOrPerson}님! 보내주신 카톡 내용 확인했습니다. 감사합니다.`
          : `안녕하세요 ${targetRoomOrPerson}님, 관련하여 카톡 드립니다. 확인 부탁드립니다!`;
      }

      const pcStatus = getUserPcAgentStatus(cleanEmail, cleanPhone);
      const pcBridgeGuideUrl = `https://sheetbot.cloud/api/user/messages/kakao/pc-agent?guide=1&email=${encodeURIComponent(cleanEmail)}&phone=${encodeURIComponent(cleanPhone)}`;

      // 파일 전송 의도 감지 시: 내 PC 카톡 브리지 원격 파일 검색 + AI 최적 파일 선정 + 구글 드라이브 폴백
      const explicitFileKeyword = String(plan.driveFileKeyword || "").trim();
      const fileExtMatch = command.match(/([가-힣a-zA-Z0-9_\-.]+\.(?:jpe?g|png|pdf|xlsx?|docx?|pptx?|hwp|csv|zip|txt))/i);
      const wantsFileAttachment =
        Boolean(explicitFileKeyword) ||
        Boolean(fileExtMatch) ||
        plan.driveOperation === "SEND_KAKAO" ||
        /(파일|사진|이미지|명세서|영수증|견적서|발주서|계약서|문서|첨부)/i.test(command);

      let attachedFilePath = "";
      let attachedFileUrl = "";
      let attachedFileName = "";
      let attachedFileRelDir = "";
      let attachedFileReason = "";
      let fileSearchNotice = "";

      if (wantsFileAttachment) {
        const keywordSet = new Set<string>();
        if (explicitFileKeyword) keywordSet.add(explicitFileKeyword);
        if (fileExtMatch?.[1]) keywordSet.add(fileExtMatch[1]);
        for (const kw of plan.queryKeywords || []) {
          const t = String(kw || "").trim();
          if (t.length >= 2) keywordSet.add(t);
        }
        const searchKeywords = Array.from(keywordSet).slice(0, 6);

        if (searchKeywords.length > 0 && pcStatus.online) {
          const searchRes = await enqueueAndAwaitPcFileSearchJob({
            userEmail: cleanEmail,
            phoneNumber: cleanPhone,
            searchKeywords,
            folderHint: String(plan.driveFolderKeyword || ""),
            timeoutMs: 8_000,
          });

          if (searchRes.ok && searchRes.files.length > 0) {
            let chosen: LocalFileCandidate = searchRes.files[0];
            // 후보가 2개 이상이거나 자연어 의도 해석이 필요하면 AI가 최적 파일과 전달 문구를 함께 선정
            if (searchRes.files.length > 1 || !fileExtMatch) {
              try {
                const candidateSummary = searchRes.files.slice(0, 10).map((f, idx) => ({
                  index: idx,
                  name: f.name,
                  folder: f.relDir || f.parentDir || "",
                  mtime: f.mtime || "",
                  sizeBytes: f.size || 0,
                  score: f.score || 0,
                }));
                const pickPrompt = [
                  `사용자 명령: "${command}"`,
                  `대상 카톡방/상대방: "${resolvedRoomName}"`,
                  `내 PC(${searchRes.pcName || "PC"})에서 검색된 파일 후보 목록:`,
                  JSON.stringify(candidateSummary),
                  `위 후보 중 사용자 명령에 가장 정확히 일치하는 파일 1개를 선택하고, 카톡으로 파일과 함께 보낼 정중한 메시지(1~2문장)를 순수 JSON으로만 응답하세요:`,
                  `{ "selectedIndex": 0, "reason": "선택 이유 1줄", "kakaoMessage": "파일과 함께 보낼 정중한 카톡 문구" }`,
                ].join("\n");
                const aiPickRes = await callAiCaller(pickPrompt, {
                  model: FAST_COPILOT_MODEL,
                  temperature: 0.1,
                  maxOutputTokens: 300,
                });
                const picked = unwrapAiCallerJson(aiPickRes);
                if (picked && typeof picked === "object") {
                  const idx = Number(picked.selectedIndex);
                  if (Number.isInteger(idx) && idx >= 0 && idx < searchRes.files.length) {
                    chosen = searchRes.files[idx];
                  }
                  if (typeof picked.reason === "string" && picked.reason.trim()) {
                    attachedFileReason = picked.reason.trim();
                  }
                  if (typeof picked.kakaoMessage === "string" && picked.kakaoMessage.trim()) {
                    suggestedReply = picked.kakaoMessage.trim();
                  }
                }
              } catch {}
            }

            attachedFilePath = chosen.path;
            attachedFileName = chosen.name;
            attachedFileRelDir = chosen.relDir || chosen.parentDir || "";
            if (!attachedFileReason) {
              attachedFileReason = `내 PC(${searchRes.pcName || "PC"})에서 파일명 정확 일치로 자동 선택`;
            }

            // AI가 가짜 사과문("찾지 못해...")을 생성했다면 실제 파일 전달 문구로 교체
            if (/(찾지\s*못해|전송해\s*드리지\s*못했|파일을\s*찾을\s*수\s*없)/.test(suggestedReply)) {
              suggestedReply = `안녕하세요 ${targetRoomOrPerson}님, 요청하신 '${attachedFileName}' 파일 전달드립니다. 확인 부탁드립니다!`;
            }
          } else if (searchRes.error) {
            fileSearchNotice = `⚠️ 내 PC 파일 검색 안내: ${searchRes.error}`;
          }
        }

        // 내 PC에서 못 찾았으면 구글 드라이브 폴백 검색
        if (!attachedFilePath && searchKeywords.length > 0 && cleanEmail && !cleanEmail.endsWith("@fts.local")) {
          try {
            const driveRes = await callDriveTool(
              "drive_list_files",
              { query: searchKeywords[0], pageSize: 5 }
            ).catch(() => null);
            const driveFiles = parseDriveToolFiles(driveRes);
            if (driveFiles.length > 0) {
              const topDrive = driveFiles[0];
              attachedFileName = topDrive.name;
              attachedFileUrl = topDrive.webContentLink || topDrive.webViewLink || "";
              attachedFileReason = "구글 드라이브에서 검색된 파일";
            }
          } catch {}
        }
      }

      // 실제 PC 카카오톡 대화방 목록 기반 AI 의미 매칭 (예: "조현화" -> "조현화 팀장님" 등)
      let aiRoomMatchNote = "";
      const syncedPcRooms = getUserPcKakaoRooms(cleanEmail, cleanPhone);
      if (syncedPcRooms.length > 0 && resolvedRoomName) {
        const exactHit = syncedPcRooms.find(
          (r) => r.name.trim().toLowerCase() === resolvedRoomName.trim().toLowerCase()
        );
        if (!exactHit) {
          try {
            const roomListSummary = syncedPcRooms.slice(0, 100).map((r) => ({
              name: r.name,
              type: r.type || "",
            }));
            const roomMatchPrompt = [
              `사용자 명령: "${command}"`,
              `추정 대상 이름: "${resolvedRoomName}"`,
              `사용자의 실제 PC 카카오톡 대화방 목록:`,
              JSON.stringify(roomListSummary),
              `위 실제 PC 카카오톡 대화방 목록 중 사용자가 지칭한 대상과 가장 정확히 일치하는 방 1개를 고르세요.`,
              `확실히 일치하는 방이 목록에 없으면 matchedRoomName을 ""로 반환하세요. 순수 JSON으로만 응답하세요:`,
              `{ "matchedRoomName": "실제 방 이름 또는 빈 문자열", "reason": "매칭 이유 1줄" }`,
            ].join("\n");
            const aiRoomRes = await callAiCaller(roomMatchPrompt, {
              model: FAST_COPILOT_MODEL,
              temperature: 0.0,
              maxOutputTokens: 160,
            });
            const parsedRoom = unwrapAiCallerJson(aiRoomRes);
            const matchedName = String(parsedRoom?.matchedRoomName || "").trim();
            if (matchedName && syncedPcRooms.some((r) => r.name === matchedName)) {
              aiRoomMatchNote =
                matchedName !== resolvedRoomName
                  ? `실제 카톡방 '${matchedName}' 자동 매칭${parsedRoom?.reason ? ` (${String(parsedRoom.reason).trim()})` : ""}`
                  : "";
              resolvedRoomName = matchedName;
            }
          } catch {}
        }
      }

      // 최종 확정된 resolvedRoomName 기준으로 첨부파일 5분 바인딩 등록
      if (attachedFilePath || attachedFileUrl) {
        rememberPendingKakaoAttachment({
          userEmail: cleanEmail,
          phoneNumber: cleanPhone,
          roomName: resolvedRoomName,
          filePaths: attachedFilePath ? [attachedFilePath] : undefined,
          fileUrls: attachedFileUrl ? [attachedFileUrl] : undefined,
          fileName: attachedFileName,
        });
      }

      const safetyWarnings = evaluateKakaoSafetyGate(suggestedReply, lastInboundMessage);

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
        ...(attachedFileName
          ? {
              attachedFileName,
              attachedFilePath: attachedFilePath || undefined,
              attachedFileUrl: attachedFileUrl || undefined,
              attachedFileRelDir: attachedFileRelDir || undefined,
              attachedFileReason: attachedFileReason || undefined,
            }
          : {}),
      };

      if (attachedFileName) {
        plan.explanation =
          `💛 [${resolvedRoomName}] 파일 + 메시지 발송이 준비되었습니다.\n` +
          (aiRoomMatchNote ? `• 🎯 ${aiRoomMatchNote}\n` : "") +
          `• 📎 ${attachedFileName} · 아래 파란 버튼으로 바로 발송하세요.`;
        plan.spokenResult = `내 PC에서 ${attachedFileName} 파일을 찾았습니다. ${resolvedRoomName} 카톡방으로 보낼 준비가 완료되었습니다.`;
      } else {
        plan.explanation =
          `💛 [${resolvedRoomName}] 카카오톡 답장 초안이 준비되었습니다.\n` +
          (aiRoomMatchNote ? `• 🎯 ${aiRoomMatchNote}\n` : "") +
          (fileSearchNotice ? `${fileSearchNotice}\n` : "") +
          `• 답장 초안: "${suggestedReply}"\n` +
          `아래 카드에서 내용을 확인·수정한 뒤 발송 방식(스마트폰 즉시 답장 / PC 카톡 자동 발송)을 선택해 주세요.`;
        plan.spokenResult = `${resolvedRoomName}님에게 보낼 카카오톡 답장 초안을 준비했습니다. 확인 후 발송 버튼을 눌러주세요.`;
      }

      executionDetails = {
        type: "KAKAO_DISPATCH",
        status: "KAKAO_DISPATCH_READY",
        kakaoDispatch: kakaoDispatchData,
      };
    } else if (plan.actionType === "PC_HEALTH") {
      // (7) 내 PC 상태·디스크·프린터·브리지 헬스 체크 (PC_HEALTH)
      const healthRes = await enqueueAndAwaitPcActionJob({
        userEmail: cleanEmail,
        phoneNumber: cleanPhone,
        jobType: "PC_HEALTH",
        actionPayload: {},
        timeoutMs: 10_000,
      });

      if (healthRes.ok && healthRes.resultData) {
        const d = healthRes.resultData;
        const disk = d.disk || {};
        const printers: string[] = Array.isArray(d.printers) ? d.printers : [];
        plan.explanation =
          `🖥️ 내 PC(${d.pcName || healthRes.pcName || "Windows PC"}) 실시간 상태 점검 결과\n` +
          `• 브리지 버전: v${d.version || "2.8.0"} (Python ${d.pythonVersion || ""})\n` +
          `• PC 카카오톡: ${d.kakaoReady ? "🟢 준비 완료" : "⚠️ 확인 필요"} (${d.kakaoDetail || ""})\n` +
          `• 열린 대화방: ${d.openRoomsCount ?? 0}개 / 동기화 방·친구: ${d.syncedRoomsCount ?? 0}개\n` +
          (disk.totalGb
            ? `• 디스크 여유: ${disk.freeGb}GB / ${disk.totalGb}GB (사용률 ${disk.usedPercent}%)\n`
            : "") +
          `• 기본 프린터: ${d.defaultPrinter || "미지정"}${printers.length > 0 ? ` (총 ${printers.length}대: ${printers.slice(0, 4).join(", ")})` : ""}`;
        plan.spokenResult = `내 PC ${d.pcName || ""} 브리지가 정상 연결되어 있습니다. 디스크 여유 공간은 ${disk.freeGb ?? "확인 불가"}기가바이트입니다.`;
        executionDetails = { type: "PC_HEALTH", status: "SUCCESS", health: d };
      } else {
        isSuccess = false;
        plan.explanation = `⚠️ 내 PC 상태 점검에 실패했습니다: ${healthRes.error || "PC 브리지 연결을 확인해 주세요."}`;
        plan.spokenResult = "내 PC 브리지에 연결할 수 없어 상태 점검에 실패했습니다.";
        executionDetails = { type: "PC_HEALTH", status: "FAILED", error: healthRes.error };
      }
    } else if (plan.actionType === "READ_KAKAO_ROOM") {
      // (8) 특정 PC 카톡방 최근 대화 로컬 DB 조회 → AI 핵심 요약·할일 정리 (READ_KAKAO_ROOM)
      let targetRoom = String(plan.targetName || plan.queryTargetEntity || "")
        .replace(/(?:카카오톡방|카카오톡|카톡방|카톡|대화방|톡방)(?:에서|의|에)?$/i, "")
        .replace(/\s*님$/i, "")
        .trim();

      // 실제 PC 카톡방 목록 기반 AI 의미 매칭
      const syncedRooms = getUserPcKakaoRooms(cleanEmail, cleanPhone);
      if (syncedRooms.length > 0 && targetRoom) {
        const exact = syncedRooms.find((r) => r.name.trim().toLowerCase() === targetRoom.toLowerCase());
        if (!exact) {
          try {
            const rRes = await callAiCaller(
              `사용자 명령: "${command}"\n추정 방 이름: "${targetRoom}"\n실제 PC 카톡방 목록: ${JSON.stringify(
                syncedRooms.slice(0, 100).map((r) => r.name)
              )}\n가장 일치하는 실제 방 이름 1개를 순수 JSON으로 반환하세요: {"matchedRoomName": ""}`,
              { model: FAST_COPILOT_MODEL, temperature: 0.0, maxOutputTokens: 120 }
            );
            const matched = String(unwrapAiCallerJson(rRes)?.matchedRoomName || "").trim();
            if (matched && syncedRooms.some((r) => r.name === matched)) {
              targetRoom = matched;
            }
          } catch {}
        }
      }

      const readRes = await enqueueAndAwaitPcActionJob({
        userEmail: cleanEmail,
        phoneNumber: cleanPhone,
        jobType: "READ_KAKAO_ROOM",
        actionPayload: { roomName: targetRoom, limit: 40 },
        timeoutMs: 12_000,
      });

      const msgs: Array<{ time: string; sender: string; mine: boolean; message: string }> =
        Array.isArray(readRes.resultData?.messages) ? readRes.resultData!.messages : [];

      if (readRes.ok && msgs.length > 0) {
        const roomLabel = String(readRes.resultData?.roomName || targetRoom);
        const transcript = msgs
          .map((m) => `[${m.time}] ${m.mine ? "나" : m.sender}: ${m.message}`)
          .join("\n")
          .slice(0, 6000);

        let aiSummary = "";
        try {
          const sumRes = await callAiCaller(
            `다음은 카카오톡 대화방 '${roomLabel}'의 최근 대화 ${msgs.length}건입니다.\n사용자 요청: "${command}"\n\n[대화 내용]\n${transcript}\n\n핵심 내용 요약, 주요 결정사항, 해야 할 일(Action Items)을 한국어로 보기 좋게 불릿으로 정리해 주세요.`,
            { model: FAST_COPILOT_MODEL, temperature: 0.2, maxOutputTokens: 600 }
          );
          aiSummary = unwrapAiCallerText(sumRes);
        } catch {}

        plan.explanation =
          `💬 [${roomLabel}] 최근 대화 ${msgs.length}건 AI 요약\n\n` +
          (aiSummary || transcript.slice(0, 800));
        plan.spokenResult = `${roomLabel} 대화방의 최근 메시지 ${msgs.length}건을 요약했습니다.`;
        executionDetails = {
          type: "READ_KAKAO_ROOM",
          status: "SUCCESS",
          roomName: roomLabel,
          messageCount: msgs.length,
        };
      } else {
        isSuccess = false;
        plan.explanation = `⚠️ [${targetRoom || "대화방"}] 대화를 불러오지 못했습니다: ${readRes.error || readRes.resultData?.error || "PC 카톡에서 해당 대화방을 한 번 열어둔 뒤 다시 시도해 주세요."}`;
        plan.spokenResult = "대화방 내용을 불러오지 못했습니다. 안내 메시지를 확인해 주세요.";
        executionDetails = {
          type: "READ_KAKAO_ROOM",
          status: "FAILED",
          error: readRes.error || readRes.resultData?.error,
        };
      }
    } else if (plan.actionType === "READ_LOCAL_DOC") {
      // (9) 내 PC 로컬 엑셀(.xlsx/.csv)/텍스트 파일 원격 조회 → AI 분석 응답 (READ_LOCAL_DOC)
      const kw = String(plan.driveFileKeyword || (plan.queryKeywords || [])[0] || "").trim();
      const docRes = await enqueueAndAwaitPcActionJob({
        userEmail: cleanEmail,
        phoneNumber: cleanPhone,
        jobType: "READ_LOCAL_DOC",
        actionPayload: { keyword: kw, folderHint: String(plan.driveFolderKeyword || ""), maxRows: 80 },
        timeoutMs: 14_000,
      });

      if (docRes.ok && docRes.resultData?.content) {
        const d = docRes.resultData;
        let aiAnswer = "";
        try {
          const ansRes = await callAiCaller(
            `사용자가 내 PC 파일 '${d.fileName}' (${d.relPath || ""})에 대해 다음과 같이 질문했습니다:\n"${command}"\n\n[파일 내용 (상위 ${d.rowCount || 0}행)]\n${String(d.content).slice(0, 7500)}\n\n위 데이터를 근거로 정확하고 보기 좋게 한국어로 답변해 주세요.`,
            { model: FAST_COPILOT_MODEL, temperature: 0.1, maxOutputTokens: 700 }
          );
          aiAnswer = unwrapAiCallerText(ansRes);
        } catch {}
        plan.explanation =
          `📊 내 PC 문서 '${d.fileName}' AI 분석 결과\n` +
          (d.relPath ? `• 위치: ${d.relPath}\n\n` : "\n") +
          (aiAnswer || String(d.content).slice(0, 800));
        plan.spokenResult = `내 PC의 ${d.fileName} 파일을 분석했습니다.`;
        executionDetails = { type: "READ_LOCAL_DOC", status: "SUCCESS", fileName: d.fileName, relPath: d.relPath };
      } else {
        isSuccess = false;
        plan.explanation = `⚠️ 내 PC 문서 조회에 실패했습니다: ${docRes.error || docRes.resultData?.error || "파일을 찾지 못했습니다."}`;
        plan.spokenResult = "내 PC에서 해당 문서를 읽지 못했습니다.";
        executionDetails = { type: "READ_LOCAL_DOC", status: "FAILED", error: docRes.error };
      }
    } else if (plan.actionType === "ZIP_AND_SEND" || plan.actionType === "CONVERT_TO_PDF") {
      // (10) 복수 파일 ZIP 압축 카톡 발송 / Office→PDF 변환 후 카톡 발송 (실제 카톡방 AI 의미 매칭 포함)
      let targetRoom = String(plan.targetName || plan.queryTargetEntity || "")
        .replace(/(?:카카오톡방|카카오톡|카톡방|카톡|대화방|톡방)(?:으로|에|한테)?$/i, "")
        .replace(/\s*님$/i, "")
        .trim();

      const syncedRooms = getUserPcKakaoRooms(cleanEmail, cleanPhone);
      if (syncedRooms.length > 0 && targetRoom) {
        const exact = syncedRooms.find((r) => r.name.trim().toLowerCase() === targetRoom.toLowerCase());
        if (!exact) {
          try {
            const rRes = await callAiCaller(
              `사용자 명령: "${command}"\n추정 대상: "${targetRoom}"\n실제 PC 카톡방/친구 목록: ${JSON.stringify(
                syncedRooms.slice(0, 100).map((r) => r.name)
              )}\n가장 일치하는 실제 이름 1개를 순수 JSON으로 반환하세요: {"matchedRoomName": ""}`,
              { model: FAST_COPILOT_MODEL, temperature: 0.0, maxOutputTokens: 120 }
            );
            const matched = String(unwrapAiCallerJson(rRes)?.matchedRoomName || "").trim();
            if (matched && syncedRooms.some((r) => r.name === matched)) targetRoom = matched;
          } catch {}
        }
      }

      const kw = String(plan.driveFileKeyword || (plan.queryKeywords || [])[0] || "").trim();
      const jobType = plan.actionType === "ZIP_AND_SEND" ? "ZIP_AND_SEND" : "CONVERT_TO_PDF";
      const actRes = await enqueueAndAwaitPcActionJob({
        userEmail: cleanEmail,
        phoneNumber: cleanPhone,
        jobType,
        actionPayload:
          jobType === "ZIP_AND_SEND"
            ? {
                searchKeywords: [kw, ...(plan.queryKeywords || [])].filter(Boolean).slice(0, 5),
                folderHint: String(plan.driveFolderKeyword || ""),
                roomName: targetRoom,
                zipName: `${kw || "파투_증빙모음"}.zip`,
                message: String(plan.messageText || ""),
              }
            : {
                keyword: kw,
                roomName: targetRoom,
                message: String(plan.messageText || ""),
              },
        timeoutMs: 25_000,
      });

      if (actRes.ok && actRes.resultData) {
        const d = actRes.resultData;
        if (jobType === "ZIP_AND_SEND") {
          plan.explanation = `📦 내 PC에서 파일 ${d.fileCount || 0}개를 '${d.zipName}'으로 압축해 [${d.sentToRoom || targetRoom}] 카톡방으로 발송 완료했습니다!`;
          plan.spokenResult = `${d.fileCount || 0}개 파일을 압축해 ${targetRoom}님께 카톡으로 전송했습니다.`;
        } else {
          plan.explanation = targetRoom
            ? `📄 '${d.pdfName}' PDF 변환 및 [${targetRoom}] 카톡방 발송을 완료했습니다!`
            : `📄 '${d.pdfName}' PDF 변환 및 저장을 완료했습니다! (${d.savedPath || ""})`;
          plan.spokenResult = `${d.pdfName || "파일"} PDF 변환 작업이 완료되었습니다.`;
        }
        executionDetails = { type: jobType, status: "SUCCESS", data: d };
      } else {
        isSuccess = false;
        plan.explanation = `⚠️ ${jobType} 실행에 실패했습니다: ${actRes.error || actRes.resultData?.error || "내 PC 브리지 상태를 확인해 주세요."}`;
        plan.spokenResult = "요청하신 PC 문서 작업에 실패했습니다.";
        executionDetails = { type: jobType, status: "FAILED", error: actRes.error };
      }
    } else if (plan.actionType === "WATCH_FOLDER") {
      // (11) 내 PC 스캔/드롭 폴더 감시 등록·해제·목록 조회 (WATCH_FOLDER)
      const folderPath = String(plan.driveFolderKeyword || "").trim();
      const op = /(해제|삭제|제거|중지)/.test(command)
        ? "remove"
        : folderPath
        ? "add"
        : "list";
      const wfRes = await enqueueAndAwaitPcActionJob({
        userEmail: cleanEmail,
        phoneNumber: cleanPhone,
        jobType: "WATCH_FOLDER",
        actionPayload: { op, folderPath },
        timeoutMs: 10_000,
      });

      if (wfRes.ok && wfRes.resultData) {
        const list: string[] = Array.isArray(wfRes.resultData.folders) ? wfRes.resultData.folders : [];
        plan.explanation =
          `📂 내 PC 자동 적재 감시 폴더 (${list.length}개)\n` +
          (list.length > 0
            ? list.map((f, i) => `${i + 1}. ${f}`).join("\n")
            : "• 등록된 감시 폴더가 없습니다. (예: '바탕화면\\스캔 폴더 감시 등록해줘')") +
          `\n\n감시 폴더에 스캔·문서 파일이 들어오면 자동으로 파투에 업로드됩니다.`;
        plan.spokenResult = `내 PC 감시 폴더 설정이 완료되었습니다. 현재 ${list.length}개 폴더를 감시 중입니다.`;
        executionDetails = { type: "WATCH_FOLDER", status: "SUCCESS", folders: list };
      } else {
        isSuccess = false;
        plan.explanation = `⚠️ 감시 폴더 설정 실패: ${wfRes.error || wfRes.resultData?.error || ""}`;
        plan.spokenResult = "감시 폴더 설정에 실패했습니다.";
        executionDetails = { type: "WATCH_FOLDER", status: "FAILED", error: wfRes.error };
      }
    } else if (plan.actionType === "SCHEDULED_KAKAO") {
      // (12) 카카오톡 예약 발송 등록 · 목록 조회 · 취소 (AI KST 시각 계산 + 실제 방 의미 매칭 + 로컬 파일 첨부)
      const isList = /(목록|리스트|조회|확인|보여)/.test(command) && !/(예약해|보내줘|취소)/.test(command);
      const isCancel = /(취소|삭제|해제)/.test(command);

      if (isList) {
        const listRes = await enqueueAndAwaitPcActionJob({
          userEmail: cleanEmail,
          phoneNumber: cleanPhone,
          jobType: "SCHEDULED_KAKAO",
          actionPayload: { op: "list" },
          timeoutMs: 10_000,
        });
        const jobs: any[] = Array.isArray(listRes.resultData?.jobs) ? listRes.resultData!.jobs : [];
        plan.explanation =
          `⏰ 예약된 PC 카카오톡 발송 목록 (${jobs.length}건)\n` +
          (jobs.length > 0
            ? jobs
                .map(
                  (j, idx) =>
                    `${idx + 1}. [${j.runAtKst}] ${j.roomName} ➔ "${String(j.message || "").slice(0, 30)}"${
                      j.fileName ? ` (📎 ${j.fileName})` : ""
                    }`
                )
                .join("\n")
            : "• 현재 대기 중인 예약 발송이 없습니다.");
        plan.spokenResult = `현재 대기 중인 카톡 예약 발송은 ${jobs.length}건입니다.`;
        executionDetails = { type: "SCHEDULED_KAKAO", status: listRes.ok ? "SUCCESS" : "FAILED", jobs };
      } else if (isCancel) {
        const targetRoom = String(plan.targetName || "")
          .replace(/(?:카카오톡방|카카오톡|카톡방|카톡|대화방|톡방|님)$/i, "")
          .trim();
        const cancelRes = await enqueueAndAwaitPcActionJob({
          userEmail: cleanEmail,
          phoneNumber: cleanPhone,
          jobType: "SCHEDULED_KAKAO",
          actionPayload: { op: "cancel", roomName: targetRoom },
          timeoutMs: 10_000,
        });
        const cnt = Number(cancelRes.resultData?.cancelledCount || 0);
        plan.explanation = `🗑️ '${targetRoom || "전체"}' 카톡 예약 발송 ${cnt}건을 취소했습니다.`;
        plan.spokenResult = `카톡 예약 발송 ${cnt}건을 취소했습니다.`;
        executionDetails = { type: "SCHEDULED_KAKAO", status: cancelRes.ok ? "SUCCESS" : "FAILED", cancelledCount: cnt };
      } else {
        // AI가 현재 KST 시각 기준으로 정확한 예약 시각(YYYY-MM-DD HH:MM:SS) 산출
        const nowKstStr = new Date(Date.now() + 9 * 3600 * 1000).toISOString().replace("T", " ").slice(0, 19);
        let runAtKst = "";
        try {
          const dtRes = await callAiCaller(
            `현재 한국 시각(KST): ${nowKstStr}\n사용자 예약 요청: "${command}"\n정확한 실행 시각을 "YYYY-MM-DD HH:MM:SS" 형식으로 계산해 순수 JSON으로만 반환하세요: {"runAtKst": "YYYY-MM-DD HH:MM:SS"}`,
            { model: FAST_COPILOT_MODEL, temperature: 0.0, maxOutputTokens: 100 }
          );
          runAtKst = String(unwrapAiCallerJson(dtRes)?.runAtKst || "").trim();
        } catch {}

        let targetRoom = String(plan.targetName || plan.queryTargetEntity || "")
          .replace(/(?:카카오톡방|카카오톡|카톡방|카톡|대화방|톡방)(?:으로|에|한테)?$/i, "")
          .replace(/\s*님$/i, "")
          .trim();

        const syncedRooms = getUserPcKakaoRooms(cleanEmail, cleanPhone);
        if (syncedRooms.length > 0 && targetRoom) {
          const exact = syncedRooms.find((r) => r.name.trim().toLowerCase() === targetRoom.toLowerCase());
          if (!exact) {
            try {
              const rRes = await callAiCaller(
                `사용자 명령: "${command}"\n추정 대상: "${targetRoom}"\n실제 PC 카톡방/친구 목록: ${JSON.stringify(
                  syncedRooms.slice(0, 100).map((r) => r.name)
                )}\n가장 일치하는 실제 이름 1개를 순수 JSON으로 반환하세요: {"matchedRoomName": ""}`,
                { model: FAST_COPILOT_MODEL, temperature: 0.0, maxOutputTokens: 120 }
              );
              const matched = String(unwrapAiCallerJson(rRes)?.matchedRoomName || "").trim();
              if (matched && syncedRooms.some((r) => r.name === matched)) targetRoom = matched;
            } catch {}
          }
        }

        // 파일 키워드가 있으면 PC에서 파일 경로도 자동 검색해 예약에 첨부
        let filePaths: string[] = [];
        let fileName = "";
        const fileKw = String(plan.driveFileKeyword || "").trim();
        if (fileKw) {
          const sRes = await enqueueAndAwaitPcFileSearchJob({
            userEmail: cleanEmail,
            phoneNumber: cleanPhone,
            searchKeywords: [fileKw],
            timeoutMs: 8_000,
          });
          if (sRes.ok && sRes.files.length > 0) {
            filePaths = [sRes.files[0].path];
            fileName = sRes.files[0].name;
          }
        }

        const addRes = await enqueueAndAwaitPcActionJob({
          userEmail: cleanEmail,
          phoneNumber: cleanPhone,
          jobType: "SCHEDULED_KAKAO",
          actionPayload: {
            op: "add",
            roomName: targetRoom,
            message: String(plan.messageText || `${targetRoom}님, 안내드립니다.`).trim(),
            runAtKst,
            filePaths,
            fileName,
          },
          timeoutMs: 12_000,
        });

        if (addRes.ok && addRes.resultData?.job) {
          const j = addRes.resultData.job;
          plan.explanation =
            `⏰ PC 카카오톡 예약 발송이 등록되었습니다!\n` +
            `• 예약 시각: ${j.runAtKst} (KST)\n` +
            `• 대상 방: ${j.roomName}\n` +
            (fileName ? `• 📎 첨부 파일: ${fileName}\n` : "") +
            `• 💬 내용: "${j.message}"`;
          plan.spokenResult = `${j.runAtKst}에 ${j.roomName}님께 카톡 예약 발송을 등록했습니다.`;
          executionDetails = { type: "SCHEDULED_KAKAO", status: "SUCCESS", job: j };
        } else {
          isSuccess = false;
          plan.explanation = `⚠️ 카톡 예약 등록 실패: ${addRes.error || addRes.resultData?.error || "예약 시각과 PC 브리지를 확인해 주세요."}`;
          plan.spokenResult = "카톡 예약 발송 등록에 실패했습니다.";
          executionDetails = { type: "SCHEDULED_KAKAO", status: "FAILED", error: addRes.error };
        }
      }
    } else if (plan.actionType === "BATCH_KAKAO_SEND") {
      // (13) 다수 거래처 안전 간격 순차 일괄 발송 (BATCH_KAKAO_SEND)
      const rawRooms = String(plan.targetName || "")
        .split(/[,/·\s]+/)
        .map((r) => r.replace(/(?:카카오톡방|카카오톡|카톡방|카톡|대화방|톡방|님)$/i, "").trim())
        .filter((r) => r.length >= 2);
      const msgText = String(plan.messageText || "").trim();

      const batchRes = await enqueueAndAwaitPcActionJob({
        userEmail: cleanEmail,
        phoneNumber: cleanPhone,
        jobType: "BATCH_KAKAO_SEND",
        actionPayload: {
          intervalSec: 4.5,
          items: rawRooms.map((roomName) => ({ roomName, message: msgText })),
        },
        timeoutMs: Math.min(60_000, Math.max(15_000, rawRooms.length * 7_000)),
      });

      if (batchRes.ok && batchRes.resultData) {
        const d = batchRes.resultData;
        plan.explanation = `📨 카톡 순차 일괄 발송 완료: 성공 ${d.sentCount || 0}건 / 실패 ${d.failedCount || 0}건 (총 ${d.total || 0}건)`;
        plan.spokenResult = `총 ${d.total || 0}건 중 ${d.sentCount || 0}건 일괄 발송을 완료했습니다.`;
        executionDetails = { type: "BATCH_KAKAO_SEND", status: "SUCCESS", data: d };
      } else {
        isSuccess = false;
        plan.explanation = `⚠️ 카톡 일괄 발송 실패: ${batchRes.error || batchRes.resultData?.error || ""}`;
        plan.spokenResult = "카톡 일괄 발송에 실패했습니다.";
        executionDetails = { type: "BATCH_KAKAO_SEND", status: "FAILED", error: batchRes.error };
      }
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

    // [파투 시트 전용화] 구글 시트 메뉴 승격(canPromote) 비활성화
    const targetSheetId = targetSpreadsheetId || "";
    const canPromote = false;
    const suggestedFunctionTitle =
      plan.suggestedFunctionTitle || (command.length > 15 ? command.slice(0, 12) + "..." : command);
    const timingMs = Date.now() - startedAtMs;

    return NextResponse.json({
      success: isSuccess,
      command,
      actionType: plan.actionType,
      fastPath: usedFastPath,
      timingMs,
      explanation: plan.explanation || "명령이 성공적으로 처리되었습니다.",
      spokenResult: plan.spokenResult || "요청하신 파투 시트 명령이 완료되었습니다.",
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
        fastPath: usedFastPath,
        timingMs,
      },
    });
  } catch (err: any) {
    console.error("[CommandExecute] Error:", err);
    return NextResponse.json({ success: false, error: err.message }, { status: 500 });
  }
}
