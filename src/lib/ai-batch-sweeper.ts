/**
 * 🎙️ Gemini Batch 비동기 수거 워커 (Async AI Batch Sweeper)
 * 
 * 구글 Gemini Batch API의 지연(2분~10분 이상)에 대응하여,
 * 서버 프로세스를 블로킹하지 않고 주기적으로 완료 여부를 점검하여
 * 구글 시트에 0초 만에 비동기로 전사/요약 결과를 채워넣는 전용 백그라운드 엔진입니다.
 */

import { queryTable, insertRows } from './setup-db';
import { callAiBatchGet, callAiBatchList, callSheetsTool, updateRows } from './egdesk-helpers';
import { checkVipAccess, deductTokens } from './token-wallet';
import { recordAiUsageLog } from './ai-usage';
import { calculateBillableTokens } from './token-calculator';
import { getKoreanTimeString } from './date-utils';
import { resolveSafeTargetRow } from './sheet-fingerprint-guard';
import { getWorkspaceCallOptionsForEmail } from './auth';
import { createTaskItem, parseActionItems, autoResolveMissedCallTasks } from './task-hub-helper';
import {
  ingestContactSignal,
  generateCounterpartyVerificationKit,
} from './relationship-intelligence';

function formatBusinessNumber(raw: any): string {
  if (!raw) return "미기재";
  const str = String(raw).trim();
  const digits = str.replace(/[^0-9]/g, "");
  if (digits.length === 10) {
    return `${digits.slice(0, 3)}-${digits.slice(3, 5)}-${digits.slice(5)}`;
  }
  return str.length > 0 ? str : "미기재";
}

let isSweeperRunning = false;
let sweeperInterval: NodeJS.Timeout | null = null;

// 🛡️ 처리 완료된 배치 잡 메모리 캐시 (프로세스 내 중복 수거 2차 원천 차단)
const processedBatchJobs = new Set<string>();

export function ensureBatchSweeperLoop(): void {
  if (typeof window !== "undefined") return;
  if (sweeperInterval) return;

  // 45초 주기 백그라운드 PENDING 잡 자생적 자동 점검
  sweeperInterval = setInterval(() => {
    void processPendingBatchJobs().catch((err) => {
      console.warn("[BatchSweeper] Background loop error:", err?.message);
    });
  }, 45000);

  if (typeof (sweeperInterval as any)?.unref === "function") {
    (sweeperInterval as any).unref();
  }
}

export async function processPendingBatchJobs(): Promise<{
  processed: number;
  succeeded: number;
  failed: number;
  pending: number;
}> {
  ensureBatchSweeperLoop();

  if (isSweeperRunning) {
    return { processed: 0, succeeded: 0, failed: 0, pending: 0 };
  }

  isSweeperRunning = true;
  let succeeded = 0;
  let failed = 0;
  let pending = 0;

  try {
    // 1. 미완료(PENDING) 상태의 배치 잡 조회
    const jobsRes = await queryTable('sheetbot_ai_batch_jobs', {
      filters: { status: 'PENDING' },
      limit: 20,
      orderBy: 'id',
      orderDirection: 'ASC',
    }).catch(() => ({ rows: [] }));

    const jobs = (jobsRes.rows || []).filter((r: any) => !r.deleted_at);

    if (jobs.length === 0) {
      return { processed: 0, succeeded: 0, failed: 0, pending: 0 };
    }

    console.log(`[BatchSweeper] 🔍 Checking ${jobs.length} pending batch job(s)...`);

    for (const job of jobs) {
      const jobId = String(job.id);
      const jobName = String(job.job_name || '');
      const userEmail = String(job.user_email || '');
      const spreadsheetId = String(job.spreadsheet_id || '');
      const rowIndex = Number(job.row_index) || 0;
      const fileName = String(job.file_name || '통화녹음');
      const targetModel = String(job.model || 'gemini-2.5-flash');

      if (!jobName || !jobName.startsWith('batches/')) {
        continue;
      }

      if (processedBatchJobs.has(jobName)) {
        continue;
      }

      // 2. 단일 0초 상태 조회 (waitMs: 0)
      try {
        const callOptions = userEmail
          ? await getWorkspaceCallOptionsForEmail(userEmail).catch(() => ({}))
          : {};
        const batchRes = await callAiBatchGet(jobName, { waitMs: 0 });

        if (batchRes.success && batchRes.state === 'JOB_STATE_SUCCEEDED') {
          console.log(`[BatchSweeper] ✅ Job ${jobName} SUCCEEDED! Updating Sheet...`);

          const rawItem = (batchRes.results && batchRes.results[0]) || {};
          let rawText = (rawItem.text || rawItem.content || rawItem.response || '').trim();

          if (rawText.startsWith('```json')) {
            rawText = rawText.replace(/^```json\s*/, '').replace(/\s*```$/, '');
          } else if (rawText.startsWith('```')) {
            rawText = rawText.replace(/^```\s*/, '').replace(/\s*```$/, '');
          }

          const jobType = String(job.job_type || (job.file_name?.startsWith('[LINK_BOOKMARK]') || !job.file_name?.match(/\.(m4a|mp3|wav|ogg)$/i) ? 'LINK_BOOKMARK' : 'RECORDING'));

          // 🛡️ 지능형 행 핑거프린트 가드: 시트 쓰기 전 사용자 행 삭제/이동 점검 및 동적 행 탐색
          let targetRow: number | null = rowIndex > 1 ? rowIndex : null;
          if (spreadsheetId) {
            const guardRes = await resolveSafeTargetRow({
              spreadsheetId,
              expectedRow: rowIndex > 1 ? rowIndex : 2,
              fileName,
              userEmail,
              callOptions,
            });

            targetRow = guardRes.safeRow;
            if (!targetRow) {
              const nowStr = getKoreanTimeString();
              if (guardRes.reason === 'ALREADY_COMPLETED') {
                console.log(`[BatchSweeper] ✅ Row for job ${jobName} (${fileName}) is already completed in sheet. Marking ticket SUCCEEDED.`);
                processedBatchJobs.add(jobName);
                await updateRows('sheetbot_ai_batch_jobs', {
                  status: 'SUCCEEDED',
                  completed_at: nowStr,
                  updated_at: nowStr,
                }, { filters: { job_name: jobName } }).catch(() => {});
                if (!jobId.startsWith('auto-') && !isNaN(Number(jobId)) && Number(jobId) > 0) {
                  await updateRows('sheetbot_ai_batch_jobs', {
                    status: 'SUCCEEDED',
                    completed_at: nowStr,
                    updated_at: nowStr,
                  }, { ids: [Number(jobId)] }).catch(() => {});
                }
                succeeded++;
                continue;
              }

              if (guardRes.reason === 'ERROR') {
                // 권한 또는 일시적 네트워크 에러 시: 24시간 이상 경과한 오래된 작업만 마감하고, 최신 작업은 다음 주기에 재시도
                const createdMs = job.created_at ? new Date(String(job.created_at).replace(' ', 'T')).getTime() : 0;
                const isExpired = createdMs > 0 && Date.now() - createdMs > 24 * 60 * 60 * 1000;
                if (isExpired) {
                  console.warn(`[BatchSweeper] 🛑 Job ${jobName} sheet access error & expired (>24h). Closing ticket.`);
                  processedBatchJobs.add(jobName);
                  await updateRows('sheetbot_ai_batch_jobs', {
                    status: 'FAILED',
                    error_message: '시트 접근 권한 만료 또는 24시간 경과로 자동 마감',
                    completed_at: nowStr,
                    updated_at: nowStr,
                  }, { filters: { job_name: jobName } }).catch(() => {});
                  if (!jobId.startsWith('auto-') && !isNaN(Number(jobId)) && Number(jobId) > 0) {
                    await updateRows('sheetbot_ai_batch_jobs', {
                      status: 'FAILED',
                      error_message: '시트 접근 권한 만료 또는 24시간 경과로 자동 마감',
                      completed_at: nowStr,
                      updated_at: nowStr,
                    }, { ids: [Number(jobId)] }).catch(() => {});
                  }
                  failed++;
                } else {
                  pending++;
                }
                continue;
              }

              console.warn(`[BatchSweeper] 🛑 Row for job ${jobName} was deleted by user or not found (${guardRes.reason}). Skipping sheet write.`);
              processedBatchJobs.add(jobName);
              await updateRows('sheetbot_ai_batch_jobs', {
                status: 'CANCELLED_USER_DELETED',
                error_message: '사용자가 구글 시트에서 해당 행을 삭제하여 시트 덮어쓰기를 안전하게 취소함',
                completed_at: nowStr,
                updated_at: nowStr,
              }, { filters: { job_name: jobName } }).catch(() => {});

              if (!jobId.startsWith('auto-') && !isNaN(Number(jobId)) && Number(jobId) > 0) {
                await updateRows('sheetbot_ai_batch_jobs', {
                  status: 'CANCELLED_USER_DELETED',
                  error_message: '사용자가 구글 시트에서 해당 행을 삭제하여 시트 덮어쓰기를 안전하게 취소함',
                  completed_at: nowStr,
                  updated_at: nowStr,
                }, { ids: [Number(jobId)] }).catch(() => {});
              }
              succeeded++;
              continue;
            }
          }

          if (jobType === 'RECEIPT') {
            // [RECEIPT] 영수증 13대 표준 컬럼 수거 (B~K열 핀포인트 갱신)
            let ocrData: any = {};
            try {
              ocrData = JSON.parse(rawText);
            } catch {
              ocrData = { merchantName: '영수증', details: rawText.slice(0, 300) };
            }

            const bNum = formatBusinessNumber(ocrData.businessNumber);
            const amtNum = ocrData.amount ? Number(String(ocrData.amount).replace(/[^0-9]/g, '')) : 0;
            const vatNum = ocrData.vat ? Number(String(ocrData.vat).replace(/[^0-9]/g, '')) : 0;
            const supplyNum = Math.max(0, amtNum - vatNum);
            const amt = amtNum.toLocaleString('ko-KR');
            const vat = vatNum.toLocaleString('ko-KR');
            const supplyAmt = supplyNum.toLocaleString('ko-KR');
            const paymentMethod = [ocrData.cardIssuer, ocrData.cardNumber].filter(Boolean).join(' ') || (ocrData.receiptType?.includes('카드') ? '신용카드' : '현금/기타');

            // 시트 A열~J열 핀포인트 갱신 (A:승인일시, B:영수증구분, C:가맹점명, D:사업자번호, E:합계금액, F:공급가액, G:부가세, H:품목/적요, I:결제수단, J:승인번호) 및 L열(분석상태)
            if (spreadsheetId && targetRow && targetRow > 1) {
              await callSheetsTool('sheets_update_range', {
                spreadsheetId,
                range: `시트1!A${targetRow}:J${targetRow}`,
                values: [[
                  ocrData.paidAt || getKoreanTimeString(),
                  ocrData.receiptType || '신용카드 영수증',
                  ocrData.merchantName || '확인 불가',
                  bNum || '-',
                  amt,
                  supplyAmt,
                  vat,
                  ocrData.details || '-',
                  paymentMethod,
                  ocrData.approvalNumber || '-',
                ]],
                preferOAuth: true,
              }, callOptions).catch((err: any) => console.warn(`[BatchSweeper] Sheet update warning: ${err.message}`));

              await callSheetsTool('sheets_update_range', {
                spreadsheetId,
                range: `시트1!L${targetRow}`,
                values: [['✅ 분석 완료']],
                preferOAuth: true,
              }, callOptions).catch(() => {});
            }

            const receiptPromptText = `비동기 영수증 분석: ${fileName}`;
            const receiptResponseText = JSON.stringify(ocrData).slice(0, 300);
            const receiptBilling = calculateBillableTokens({
              promptText: receiptPromptText,
              responseText: receiptResponseText,
              additionalBillingFactor: 0.5,
            });
            await deductTokens(userEmail, receiptBilling.billableTokens).catch(() => {});

            void recordAiUsageLog({
              userEmail,
              caller: 'sheetbot-receipt-batch-sweeper',
              purpose: `영수증 AI 장부화 [AI 배치(50% 절감)] (${targetModel} / 0.5x)`,
              model: targetModel,
              promptTokens: receiptBilling.promptTokens,
              completionTokens: receiptBilling.completionTokens,
              totalTokens: receiptBilling.billableTokens,
              promptText: receiptPromptText,
              responseText: receiptResponseText,
            });
          } else if (jobType === 'BUSINESS_CARD') {
            // [BUSINESS_CARD] 명함 11대 표준 컬럼 수거 (B~I열 핀포인트 갱신)
            let ocrData: any = {};
            try {
              ocrData = JSON.parse(rawText);
            } catch {
              ocrData = { name: '명함', details: rawText.slice(0, 300) };
            }

            // 시트 B열~I열 핀포인트 갱신 (B:성함, C:직함, D:회사명, E:휴대폰, F:이메일, G:유선전화, H:회사주소, I:상세정보)
            if (spreadsheetId && targetRow && targetRow > 1) {
              await callSheetsTool('sheets_update_range', {
                spreadsheetId,
                range: `시트1!B${targetRow}:I${targetRow}`,
                values: [[
                  ocrData.name || '확인 불가',
                  ocrData.title || '미기재',
                  ocrData.company || '미기재',
                  ocrData.mobile || '미기재',
                  ocrData.email || '미기재',
                  ocrData.tel || '미기재',
                  ocrData.address || '미기재',
                  ocrData.details || '-',
                ]],
                preferOAuth: true,
              }, callOptions).catch((err: any) => console.warn(`[BatchSweeper] Sheet update warning: ${err.message}`));
            }

            const cardPromptText = `비동기 명함 분석: ${fileName}`;
            const cardResponseText = JSON.stringify(ocrData).slice(0, 300);
            const cardBilling = calculateBillableTokens({
              promptText: cardPromptText,
              responseText: cardResponseText,
              additionalBillingFactor: 0.5,
            });
            await deductTokens(userEmail, cardBilling.billableTokens).catch(() => {});

            void recordAiUsageLog({
              userEmail,
              caller: 'sheetbot-card-batch-sweeper',
              purpose: `명함 AI 인맥화 [AI 배치(50% 절감)] (${targetModel} / 0.5x)`,
              model: targetModel,
              promptTokens: cardBilling.promptTokens,
              completionTokens: cardBilling.completionTokens,
              totalTokens: cardBilling.billableTokens,
              promptText: cardPromptText,
              responseText: cardResponseText,
            });
          } else if (jobType === 'LINK_BOOKMARK') {
            // [LINK_BOOKMARK] 웹 링크 및 유튜브 3줄 요약 수거
            let finalSummary = rawText;
            try {
              const parsed = JSON.parse(rawText);
              if (parsed.summary) finalSummary = parsed.summary;
            } catch {}
            if (finalSummary.length < 5) {
              finalSummary = '1. 원본 링크 참조\n2. 주요 콘텐츠 확인 완료\n3. 후속 검토 요망';
            }

            // 구글 시트 F열 핀포인트 갱신
            if (spreadsheetId && targetRow && targetRow > 1) {
              await callSheetsTool('sheets_update_range', {
                spreadsheetId,
                range: `시트1!F${targetRow}:F${targetRow}`,
                values: [[finalSummary]],
                preferOAuth: true,
              }, callOptions).catch((err: any) => console.warn(`[BatchSweeper] Sheet update warning: ${err.message}`));
            }

            const linkPromptText = `비동기 수거 링크 분석: ${fileName}`;
            const linkBilling = calculateBillableTokens({
              promptText: linkPromptText,
              responseText: finalSummary,
              additionalBillingFactor: 0.5,
            });

            await deductTokens(userEmail, linkBilling.billableTokens).catch(() => {});

            void recordAiUsageLog({
              userEmail,
              caller: 'sheetbot-link-batch-sweeper',
              purpose: `웹 링크/유튜브 AI 3줄 요약 [AI 배치(50% 절감)] (${targetModel} / 0.5x)`,
              model: targetModel,
              promptTokens: linkBilling.promptTokens,
              completionTokens: linkBilling.completionTokens,
              totalTokens: linkBilling.billableTokens,
              promptText: linkPromptText,
              responseText: finalSummary,
            });
          } else if (jobType === 'MEETING') {
            // [MEETING] 회의록 대장 수거 (B: 회의명/주제, C: 참석자, F: 3줄 요약, G: 결정사항/Action Items, H: 화자별 전사록)
            let meetingTitle = '회의록';
            let participants = '본인, 참석자';
            let summary = '1. 회의 안건 확인\n2. 주요 논의 진행\n3. 후속 과제 도출';
            let actionItems = '• 담당자 확인 필요';
            let transcript = '회의 음성 분석 완료';

            try {
              const parsed = JSON.parse(rawText);
              if (parsed.title) meetingTitle = parsed.title;
              if (parsed.topic) meetingTitle = parsed.topic;
              if (parsed.participants) {
                participants = Array.isArray(parsed.participants)
                  ? parsed.participants.join(', ')
                  : String(parsed.participants);
              }
              if (parsed.summary) summary = parsed.summary;
              if (parsed.actionItems) actionItems = parsed.actionItems;
              if (parsed.transcript) transcript = parsed.transcript;
            } catch {
              if (rawText.length > 0) {
                summary = rawText.slice(0, 300);
                transcript = rawText;
              }
            }

            if (spreadsheetId && targetRow && targetRow > 1) {
              // B~C열 (회의명, 참석자) 갱신
              await callSheetsTool('sheets_update_range', {
                spreadsheetId,
                range: `시트1!B${targetRow}:C${targetRow}`,
                values: [[meetingTitle, participants]],
                preferOAuth: true,
              }, callOptions).catch((err: any) => console.warn(`[BatchSweeper] Meeting B:C update warning: ${err.message}`));

              // F~H열 (요약, Action Items, 상세 회의록) 갱신
              await callSheetsTool('sheets_update_range', {
                spreadsheetId,
                range: `시트1!F${targetRow}:H${targetRow}`,
                values: [[summary, actionItems, transcript]],
                preferOAuth: true,
              }, callOptions).catch((err: any) => console.warn(`[BatchSweeper] Meeting F:H update warning: ${err.message}`));
            }

            // [스마트 통합 할 일 허브 (Task Hub) 연동]
            try {
              const parsedTasks = parseActionItems(actionItems);
              for (const task of parsedTasks) {
                await createTaskItem({
                  userEmail,
                  sourceType: "MEETING_RECORDING",
                  sourceRef: fileName,
                  contactName: meetingTitle,
                  taskTitle: task.title,
                  dueDate: task.dueDate,
                  priority: task.priority,
                  badgeText: "회의록",
                }).catch((e: any) => console.warn("[BatchSweeper] createTaskItem error:", e.message));
              }
            } catch (taskErr: any) {
              console.warn("[BatchSweeper] Meeting Task Hub integration error:", taskErr.message);
            }

            const meetingPromptText = `비동기 수거 회의 음성 분석: ${fileName}`;
            const meetingBilling = calculateBillableTokens({
              promptText: meetingPromptText,
              responseText: rawText,
              additionalBillingFactor: 0.5,
            });

            await deductTokens(userEmail, meetingBilling.billableTokens).catch(() => {});

            void recordAiUsageLog({
              userEmail,
              caller: 'sheetbot-meeting-batch-sweeper',
              purpose: `회의 녹음 AI 회의록 정리 및 Action Items [AI 배치(50% 절감)] (${targetModel} / 0.5x)`,
              model: targetModel,
              promptTokens: meetingBilling.promptTokens,
              completionTokens: meetingBilling.completionTokens,
              totalTokens: meetingBilling.billableTokens,
              promptText: meetingPromptText,
              responseText: summary,
            });
          } else {
            // [RECORDING] 통화 녹음 대장 수거 (E: 요약, F: Action Items, G: 전사문)
            let summary = '1. 통화 확인 완료\n2. 후속 조치 요망\n3. 상세 내용 녹음 참조';
            let actionItems = '• 담당자 확인 필요';
            let transcript = '음성 분석 완료';
            let parsedRecordingJson: any = null;

            try {
              const parsed = JSON.parse(rawText);
              parsedRecordingJson = parsed;
              if (parsed.summary) summary = parsed.summary;
              if (parsed.actionItems) actionItems = parsed.actionItems;
              if (parsed.transcript) transcript = parsed.transcript;
            } catch {
              if (rawText.length > 0) {
                summary = rawText.slice(0, 300);
                transcript = rawText;
              }
            }

            if (spreadsheetId && targetRow && targetRow > 1) {
              await callSheetsTool('sheets_update_range', {
                spreadsheetId,
                range: `시트1!E${targetRow}:G${targetRow}`,
                values: [[summary, actionItems, transcript]],
                preferOAuth: true,
              }, callOptions).catch((err: any) => console.warn(`[BatchSweeper] Sheet update warning: ${err.message}`));

              // 파일명에서 상대방 이름 복원하여 B열 보정
              try {
                const cleanName = fileName.replace(/^\[SheetBot\]\s*/i, '').replace(/\.[^.]+$/, '');
                const m = cleanName.match(/^([^_]+)_(\d{9,12})_(\d{8,14})$/);
                if (m) {
                  const rawName = m[1].trim();
                  const phone = m[2].trim();
                  const fPhone = phone.length === 11 ? `${phone.slice(0, 3)}-${phone.slice(3, 7)}-${phone.slice(7)}` : phone;
                  const fullContact = `${rawName} (${fPhone})`;
                  await callSheetsTool('sheets_update_range', {
                    spreadsheetId,
                    range: `시트1!B${targetRow}`,
                    values: [[fullContact]],
                    preferOAuth: true,
                  }, callOptions).catch(() => {});
                }
              } catch {}
            }

            // [스마트 통합 할 일 허브 (Task Hub) 연동]
            try {
              let detectedContact = fileName;
              const cleanName = fileName.replace(/^\[SheetBot\]\s*/i, '').replace(/\.[^.]+$/, '');
              const m = cleanName.match(/^([^_]+)_(\d{9,12})_(\d{8,14})$/);
              if (m) {
                detectedContact = `${m[1].trim()} (${m[2].trim()})`;
              }

              // 1. 기존 부재중 전화 할 일 자동 해결(DONE)
              await autoResolveMissedCallTasks(userEmail, detectedContact).catch((e: any) =>
                console.warn("[BatchSweeper] autoResolveMissedCallTasks error:", e.message)
              );

              // 2. 추출된 Action Items를 스마트 할 일 대장에 자동 등록
              const parsedTasks = parseActionItems(actionItems);
              for (const task of parsedTasks) {
                await createTaskItem({
                  userEmail,
                  sourceType: "CALL_RECORDING",
                  sourceRef: fileName,
                  contactName: detectedContact,
                  taskTitle: task.title,
                  dueDate: task.dueDate,
                  priority: task.priority,
                  badgeText: "통화 녹음",
                }).catch((e: any) => console.warn("[BatchSweeper] createTaskItem error:", e.message));
              }

              // 3. 관계 인텔리전스 · 음성 감정 시그널 자동 적재 — 👑 VIP 전용 (비-VIP 0토큰)
              if (
                parsedRecordingJson &&
                (parsedRecordingJson.relationshipIntelligence || parsedRecordingJson.emotionAnalysis)
              ) {
                const vipStatus = await checkVipAccess(userEmail).catch(() => ({ allowed: false }));
                if (vipStatus.allowed) {
                  const rel = parsedRecordingJson.relationshipIntelligence || {};
                  const emo = parsedRecordingJson.emotionAnalysis || null;
                  const redFlags: string[] = Array.isArray(rel.detectedRedFlags) ? rel.detectedRedFlags : [];
                  const ingested = await ingestContactSignal({
                    userEmail,
                    contactName: detectedContact,
                    sourceType: "CALL_RECORDING",
                    sourceRef: fileName,
                    multiLabels: Array.isArray(rel.multiLabels) ? rel.multiLabels : [],
                    emotion: emo,
                    closeness: rel.closeness,
                    favorability: rel.favorability,
                    interest: rel.interest,
                    riskUrgency: rel.riskUrgency,
                    fraudRisk: rel.fraudRisk,
                    authenticityConsistency: rel.authenticityConsistency,
                    flatteryDetected: Boolean(rel.flatteryDetected),
                    insincerityDetected: Boolean(rel.insincerityDetected),
                    detectedRedFlags: redFlags,
                    evidenceText: rel.evidenceText || summary,
                    confidence: emo?.confidence ?? 0.85,
                  }).catch(() => null);

                  const highRisk =
                    Number(rel.fraudRisk ?? 0) >= 45 ||
                    Number(ingested?.profile?.final_risk_score ?? 0) >= 50 ||
                    redFlags.length > 0;
                  if (highRisk) {
                    await generateCounterpartyVerificationKit({
                      userEmail,
                      contactName: detectedContact,
                      recentContextText: `${summary}\n근거: ${rel.evidenceText || ""}`,
                      persist: true,
                    }).catch((e: any) =>
                      console.warn("[BatchSweeper] verification kit error:", e?.message)
                    );
                  }
                }
              }
            } catch (taskErr: any) {
              console.warn("[BatchSweeper] Task Hub integration error:", taskErr.message);
            }

            const voicePromptText = `비동기 수거 음성 분석: ${fileName}`;
            const voiceBilling = calculateBillableTokens({
              promptText: voicePromptText,
              responseText: rawText,
              additionalBillingFactor: 0.5,
            });

            await deductTokens(userEmail, voiceBilling.billableTokens).catch(() => {});

            void recordAiUsageLog({
              userEmail,
              caller: 'sheetbot-voice-batch-sweeper',
              purpose: `통화 녹음 AI STT 및 3줄 요약/Action Items [AI 배치(50% 절감)] (${targetModel} / 0.5x)`,
              model: targetModel,
              promptTokens: voiceBilling.promptTokens,
              completionTokens: voiceBilling.completionTokens,
              totalTokens: voiceBilling.billableTokens,
              promptText: voicePromptText,
              responseText: summary,
            });
          }

          processedBatchJobs.add(jobName);

          // 공통: 잡 상태 SUCCEEDED로 마감 (job_name 유일키 필터 + ids 2중 안전 갱신)
          const nowStr = getKoreanTimeString();
          await updateRows('sheetbot_ai_batch_jobs', {
            status: 'SUCCEEDED',
            completed_at: nowStr,
            updated_at: nowStr,
          }, { filters: { job_name: jobName } }).catch((err: any) => {
            console.warn(`[BatchSweeper] Warning updating status by job_name: ${err?.message}`);
          });

          if (!jobId.startsWith('auto-') && !isNaN(Number(jobId)) && Number(jobId) > 0) {
            await updateRows('sheetbot_ai_batch_jobs', {
              status: 'SUCCEEDED',
              completed_at: nowStr,
              updated_at: nowStr,
            }, { ids: [Number(jobId)] }).catch(() => {});
          }

          succeeded++;
        } else if (batchRes.state === 'JOB_STATE_FAILED' || batchRes.state === 'JOB_STATE_CANCELLED') {
          console.warn(`[BatchSweeper] ❌ Job ${jobName} FAILED (${batchRes.error || batchRes.state})`);
          processedBatchJobs.add(jobName);
          const nowStr = getKoreanTimeString();
          await updateRows('sheetbot_ai_batch_jobs', {
            status: 'FAILED',
            error_message: batchRes.error || 'Gemini Batch failed',
            completed_at: nowStr,
            updated_at: nowStr,
          }, { filters: { job_name: jobName } }).catch(() => {});

          if (!jobId.startsWith('auto-') && !isNaN(Number(jobId)) && Number(jobId) > 0) {
            await updateRows('sheetbot_ai_batch_jobs', {
              status: 'FAILED',
              error_message: batchRes.error || 'Gemini Batch failed',
              completed_at: nowStr,
              updated_at: nowStr,
            }, { ids: [Number(jobId)] }).catch(() => {});
          }

          // 실패 문구 기입 시에도 핑거프린트 가드 적용
          let failTargetRow: number | null = rowIndex;
          if (spreadsheetId && rowIndex > 1) {
            const guardRes = await resolveSafeTargetRow({
              spreadsheetId,
              expectedRow: rowIndex,
              fileName,
              userEmail,
              callOptions,
            });
            failTargetRow = guardRes.safeRow;
          }

          const jobType = String(job.job_type || (job.file_name?.startsWith('[LINK_BOOKMARK]') || !job.file_name?.match(/\.(m4a|mp3|wav|ogg)$/i) ? 'LINK_BOOKMARK' : 'RECORDING'));
          if (spreadsheetId && failTargetRow && failTargetRow > 1) {
            if (jobType === 'LINK_BOOKMARK') {
              await callSheetsTool('sheets_update_range', {
                spreadsheetId,
                range: `시트1!F${failTargetRow}:F${failTargetRow}`,
                values: [['⚠️ AI 배치 요약 실패 (재시도 요망)']],
                preferOAuth: true,
              }, callOptions).catch(() => {});
            } else {
              await callSheetsTool('sheets_update_range', {
                spreadsheetId,
                range: `시트1!E${failTargetRow}:G${failTargetRow}`,
                values: [['⚠️ AI 배치 분석 실패 (재분석 지원)', '-', '-']],
                preferOAuth: true,
              }, callOptions).catch(() => {});
            }
          }
          failed++;
        } else {
          // 아직 구글에서 처리 중 (JOB_STATE_RUNNING / JOB_STATE_PENDING)
          pending++;
        }
      } catch (err: any) {
        console.warn(`[BatchSweeper] Check error for job ${jobName}:`, err.message);
        pending++;
      }
    }
  } catch (globalErr: any) {
    console.error('[BatchSweeper] Fatal error in sweeper:', globalErr.message);
  } finally {
    isSweeperRunning = false;
  }

  return {
    processed: succeeded + failed + pending,
    succeeded,
    failed,
    pending,
  };
}
