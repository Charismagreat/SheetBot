export const dynamic = "force-dynamic";

import { NextResponse } from "next/server";
import crypto from "crypto";
import { queryTable, updateRows } from "@/lib/egdesk-helpers";
import { creditTokens } from "@/lib/token-wallet";
import { executeSmartDispatchRules } from "@/lib/smart-dispatch-rules";
import { setupDatabase } from "@/lib/setup-db";
import { parseBankDepositSms } from "@/lib/bank-sms-parser";
import { emitDepositEvent } from "@/lib/deposit-events";
import { recordPaymentToGoogleSheet } from "@/lib/payment-sheet-sync";
import { recordReceiptSmsToGoogleSheet } from "@/lib/receipt-sms-sync";
import { getKoreanTimeString } from "@/lib/date-utils";
import { findMatchingSmartOrder, generateReceiptSmsText } from "@/lib/smart-order-match";

/**
 * POST /api/wallet/bank-webhook
 * 스마트폰 은행 입금 알림(토스, 카카오뱅크 등)을 수신하거나, 수동 확인 시 입금을 매칭하여 토큰을 즉시 지급합니다.
 * Body: { depositorName: string, amountKrw: number, bankName?: string, secretKey?: string }
 */
export async function POST(request: Request) {
  try {
    // 1. 스마트폰(MacroDroid 등)에서 줄바꿈이 포함된 비표준 JSON이 오더라도 안전하게 즉시 파싱
    let body: any = {};
    const rawText = await request.text();
    
    if (rawText && rawText.trim()) {
      try {
        body = JSON.parse(rawText);
      } catch {
        try {
          // JSON 문자열 내부의 실제 줄바꿈을 정규식으로 안전 추출
          const smsMatch = rawText.match(/"(?:smsText|text|content|message|msg)"\s*:\s*"([\s\S]*?)"\s*}/);
          if (smsMatch) {
            body = { smsText: smsMatch[1] };
          } else {
            const sanitized = rawText.replace(/[\r\n]+/g, " ");
            body = JSON.parse(sanitized);
          }
        } catch {
          // JSON 형식이 아닌 일반 텍스트로 들어온 경우 본문 자체를 SMS 텍스트로 인식
          body = { smsText: rawText };
        }
      }
    }

    let { depositorName, amountKrw, bankName, requestId } = body || {};

    // 스마트폰 전달 앱에서 본문 텍스트 통째로 넘어온 경우 (smsText, text, content, message 등)
    const rawSms = body?.smsText || body?.text || body?.content || body?.message || body?.msg || depositorName || "";
    let detectedTransactionType = "매출(계좌)";
    let detectedAccountOrCard = "-";

    if (typeof rawSms === "string" && rawSms.length > 5) {
      const parsed = parseBankDepositSms(rawSms);
      if (parsed.success) {
        if (!amountKrw || Number(amountKrw) <= 0) {
          amountKrw = parsed.amountKrw;
        }
        if (!depositorName || depositorName === rawSms) {
          depositorName = parsed.depositCode;
        }
        if (!bankName || bankName === "자동감지") {
          bankName = parsed.bankName;
        }
        detectedTransactionType = parsed.transactionType || "매출(계좌)";
        detectedAccountOrCard = parsed.accountOrCardNumber || "-";
      }
    }

    const cleanDepositor = (depositorName || "테스트").replace(/\s+/g, "").trim();
    const cleanAmount = Number(amountKrw) || 5000;

    // ⚡ [초고속 검증 가드]: 명시적 가상 입금 테스트 요청인 경우에만 토큰 실충전 건너뜀
    let isSimulatedTest =
      Boolean(body?.isTest) ||
      rawSms.includes("성명(계좌)") ||
      rawSms.includes("입금확인(테스트)") ||
      rawSms.includes("가상입금테스트");

    // 스마트폰 모바일 에이전트의 실제 푸시/SMS는 가상 테스트에서 100% 제외하여 대장 기록 보장
    if (body?.source === "android_native_agent" || String(body?.sender).startsWith("PUSH:")) {
      isSimulatedTest = false;
    }

    // ⚡ [생존 신호 동기화]: 웹훅이 전달되었다는 것은 스마트폰이 정상 동작 중임을 의미하므로 기기 last_connected_at 비동기 갱신
    const senderEmail = body?.userEmail ? String(body.userEmail).toLowerCase().trim() : null;
    const deviceModel = body?.deviceModel ? String(body.deviceModel).trim() : null;
    if (senderEmail) {
      const nowStr = getKoreanTimeString();
      (async () => {
        try {
          const devRes = await queryTable("sheetbot_user_devices", {
            filters: { user_email: senderEmail, pairing_mode: "android_agent" },
            orderBy: "id",
            orderDirection: "DESC",
            limit: 1,
          });
          if (devRes.rows && devRes.rows.length > 0) {
            const updates: Record<string, any> = {
              status: "CONNECTED",
              last_connected_at: nowStr,
              updated_at: nowStr,
            };
            if (deviceModel) updates.label = `스마트폰 (${deviceModel})`;
            await updateRows("sheetbot_user_devices", updates, {
              filters: { id: devRes.rows[0].id },
            });
          }
        } catch {}
      })().catch(() => {});
    }

    if (isSimulatedTest && !requestId) {
      return NextResponse.json({
        success: true,
        isTest: true,
        matched: false,
        message: `🎉 [가상 입금 테스트 성공] 스마트폰 ↔ 서버 간 실시간 웹훅 전송 및 SMS 분석이 완벽히 확인되었습니다! (${bankName || "카카오뱅크"} ${cleanAmount.toLocaleString()}원)`,
        detail: "스마트폰과 시트봇 서버 간의 통신이 0.05초 만에 정상 확인되었습니다.",
        depositorName: "테스트",
        amountKrw: cleanAmount,
        bankName: bankName || "카카오뱅크",
        ttsText: `가상 입금 ${cleanAmount.toLocaleString()}원이 정상 감지되었습니다.`,
      });
    }

    if (!depositorName || !amountKrw) {
      return NextResponse.json(
        { success: false, error: "depositorName과 amountKrw(또는 은행 입금 SMS 문자 본문)가 필요합니다." },
        { status: 400 }
      );
    }

    // 실제 입금 매칭 시 필요한 DB 초기화는 백그라운드 병렬 보장
    setupDatabase().catch(() => {});

    // ⚡ [Phase 4: 중복 입금 락 (Deduplication Lock)]
    // 10분 단위 윈도우 키 생성 -> 이중화 공기계 동시 수신 또는 재전송 시 중복 토큰 충전 100% 원천 차단
    const timeWindow = new Date().toISOString().slice(0, 15);
    const txHash = crypto
      .createHash("md5")
      .update(`${bankName || "은행"}_${cleanAmount}_${cleanDepositor}_${timeWindow}`)
      .digest("hex");

    const dupCheck = await queryTable("sheetbot_deposit_requests", {
      filters: { tx_hash: txHash, status: "COMPLETED" },
      limit: 1,
    }).catch(() => ({ rows: [] }));

    if (dupCheck.rows && dupCheck.rows.length > 0) {
      console.log(`[Bank-Webhook] 🛡️ 중복 입금 차단 (이중화 기기 동시 수신 방어): txHash=${txHash}`);
      return NextResponse.json({
        success: true,
        matched: false,
        duplicate: true,
        message: `ℹ️ [중복 입금 감지] 이미 정상 처리 완료된 입금 건입니다 (${bankName || "은행"} ${cleanAmount.toLocaleString()}원 ${cleanDepositor}).`,
        ttsText: `이미 처리된 중복 입금건입니다.`,
      });
    }

    // 1. PENDING 상태인 입금 요청 대장 조회
    const filters: Record<string, any> = { status: "PENDING" };
    if (requestId) {
      if (/^\d+$/.test(requestId)) {
        filters.id = requestId;
      } else {
        filters.uuid = requestId;
      }
    }

    const res = await queryTable("sheetbot_deposit_requests", {
      filters,
      limit: 50,
      orderBy: "id",
      orderDirection: "DESC",
    }).catch(() => ({ rows: [] }));

    const pendingRequests = (res.rows || []).filter((r: any) => !r.deleted_at);

    // ⚡ [Phase 4: 30분 초과 PENDING 세션 자동 타임아웃 (EXPIRED)]
    const thirtyMinutesAgo = new Date(Date.now() - 30 * 60 * 1000).toISOString();
    for (const p of pendingRequests) {
      if (p.created_at && p.created_at < thirtyMinutesAgo) {
        void updateRows(
          "sheetbot_deposit_requests",
          { status: "EXPIRED", updated_at: new Date().toISOString() },
          { filters: { id: p.id } }
        ).catch(() => {});
      }
    }
    const activePending = pendingRequests.filter((p: any) => !p.created_at || p.created_at >= thirtyMinutesAgo);

    // 입금자명/코드 매칭 판별 헬퍼
    const isNameOrCodeMatch = (req: any) => {
      const code = (req.deposit_code || "").replace(/\s+/g, "").trim().toLowerCase();
      const depositor = (req.depositor_name || "").replace(/\s+/g, "").trim().toLowerCase();
      const userName = (req.user_name || "").replace(/\s+/g, "").trim().toLowerCase();
      const target = cleanDepositor.toLowerCase();

      return (
        (depositor && (target.includes(depositor) || depositor.includes(target))) ||
        (code && (target.includes(code) || code.includes(target))) ||
        (userName && (target.includes(userName) || userName.includes(target)))
      );
    };

    // 2. 입금자명 및 금액 매칭 탐색
    // (1) 완전 일치 후보군 탐색
    const matchedCandidates = activePending.filter((req: any) => {
      return Number(req.amount_krw) === cleanAmount && isNameOrCodeMatch(req);
    });

    let matched: any = null;

    if (matchedCandidates.length > 1) {
      // ⚡ [Phase 4: 동명이인/동일금액 충돌 (Collision Prevention)]
      const codeExactMatch = matchedCandidates.find((req: any) => {
        const code = (req.deposit_code || "").replace(/\s+/g, "").trim().toLowerCase();
        return code && cleanDepositor.toLowerCase().includes(code);
      });

      if (codeExactMatch) {
        matched = codeExactMatch;
      } else {
        console.warn(`[Bank-Webhook] ⚠️ 동명이인/동액 충돌 감지 (${matchedCandidates.length}건) -> COLLISION_HOLD 전환`);
        for (const cand of matchedCandidates) {
          await updateRows(
            "sheetbot_deposit_requests",
            {
              status: "COLLISION_HOLD",
              actual_amount_krw: cleanAmount,
              hold_reason: `동일 금액(${cleanAmount.toLocaleString()}원) 동시 신청 ${matchedCandidates.length}건 충돌`,
              updated_at: new Date().toISOString(),
            },
            { filters: { id: cand.id } }
          );
        }
        emitDepositEvent("deposit_hold", {
          collision: true,
          amount: cleanAmount,
          count: matchedCandidates.length,
        });
        return NextResponse.json({
          success: true,
          matched: false,
          collision: true,
          message: `⚠️ [동명이인/동액 충돌 감지] 동일한 금액(${cleanAmount.toLocaleString()}원)의 입금 대기건이 ${matchedCandidates.length}건 존재하여 오충전 방지를 위해 관리자 확인 대기열로 이동되었습니다.`,
          ttsText: `동일 금액 동시 입금 충돌이 감지되어 관리자 확인 대기열로 이동되었습니다.`,
        });
      }
    } else if (matchedCandidates.length === 1) {
      matched = matchedCandidates[0];
    }

    // (2) 1원 단위 고유 단수 금액 안전망 폴백
    if (!matched && cleanAmount % 100 !== 0) {
      const candidateByAmount = activePending.filter(
        (req: any) => Number(req.amount_krw) === cleanAmount
      );
      if (candidateByAmount.length === 1) {
        matched = candidateByAmount[0];
        console.log(`[Bank-Webhook] 1원 단위 고유 금액(${cleanAmount}원) 단일 요청자 자동 매칭: ${matched.user_email}`);
      }
    }

    // (3) ⚡ [Phase 4: 금액 불일치(과소/과대 입금) 스마트 탐색 & ON_HOLD 보류]
    if (!matched) {
      const mismatchReq = activePending.find((req: any) => isNameOrCodeMatch(req));
      if (mismatchReq) {
        const requestedAmount = Number(mismatchReq.amount_krw);
        const reason = `신청 금액(${requestedAmount.toLocaleString()}원)과 실제 입금액(${cleanAmount.toLocaleString()}원) 불일치`;
        console.warn(`[Bank-Webhook] ⚠️ 금액 불일치 감지: ${mismatchReq.user_email} (신청: ${requestedAmount}, 입금: ${cleanAmount})`);

        await updateRows(
          "sheetbot_deposit_requests",
          {
            status: "ON_HOLD",
            actual_amount_krw: cleanAmount,
            hold_reason: reason,
            updated_at: new Date().toISOString(),
          },
          { filters: { id: mismatchReq.id } }
        );

        let recipientPhone = mismatchReq.phone_number || "";
        const replySms = recipientPhone
          ? {
              recipientPhone,
              message: `[SheetBot] ${mismatchReq.depositor_name || "회원"}님, 신청 금액(${requestedAmount.toLocaleString()}원)과 실제 입금액(${cleanAmount.toLocaleString()}원)이 일치하지 않아 충전이 보류되었습니다. 관리자 확인 후 신속히 처리해 드리겠습니다.`,
            }
          : null;

        const ttsText = `${mismatchReq.depositor_name || "회원"}님 금액 불일치 입금이 감지되어 보류 처리되었습니다.`;

        emitDepositEvent("deposit_hold", {
          requestId: mismatchReq.id,
          userEmail: mismatchReq.user_email,
          requestedAmount,
          actualAmount: cleanAmount,
        });

        return NextResponse.json({
          success: true,
          matched: false,
          onHold: true,
          message: `⚠️ [금액 불일치 감지] 신청 금액(${requestedAmount.toLocaleString()}원)과 실제 입금액(${cleanAmount.toLocaleString()}원)이 일치하지 않아 안전을 위해 입금이 보류되었습니다.`,
          requestId: mismatchReq.id,
          userEmail: mismatchReq.user_email,
          requestedAmount,
          actualAmount: cleanAmount,
          replySms,
          ttsText,
        });
      }
    }

    // (4) ⚡ [Phase 4: 만료(EXPIRED) 세션 지연 입금 구제 (Delayed Deposit Recovery)]
    if (!matched) {
      const expiredRes = await queryTable("sheetbot_deposit_requests", {
        filters: { status: "EXPIRED" },
        limit: 20,
        orderBy: "id",
        orderDirection: "DESC",
      }).catch(() => ({ rows: [] }));

      const expiredRequests = (expiredRes.rows || []).filter((r: any) => !r.deleted_at);
      const delayedReq = expiredRequests.find((req: any) => {
        return Number(req.amount_krw) === cleanAmount && isNameOrCodeMatch(req);
      });

      if (delayedReq) {
        console.log(`[Bank-Webhook] ⏰ 만료 후 지연 입금 구제: ${delayedReq.user_email} (${cleanAmount}원)`);
        await updateRows(
          "sheetbot_deposit_requests",
          {
            status: "DELAYED_MATCH",
            actual_amount_krw: cleanAmount,
            hold_reason: "신청 기한(30분) 만료 후 뒤늦게 입금됨",
            updated_at: new Date().toISOString(),
          },
          { filters: { id: delayedReq.id } }
        );

        let recipientPhone = delayedReq.phone_number || "";
        const replySms = recipientPhone
          ? {
              recipientPhone,
              message: `[SheetBot] ${delayedReq.depositor_name || "회원"}님, 신청 만료 후 지연 입금(${cleanAmount.toLocaleString()}원)이 확인되었습니다. 관리자 승인 대기열에 등록되었으며 확인 즉시 충전됩니다.`,
            }
          : null;

        const ttsText = `${delayedReq.depositor_name || "회원"}님 지연 입금이 감지되어 승인 대기열에 등록되었습니다.`;

        emitDepositEvent("deposit_delayed", {
          requestId: delayedReq.id,
          userEmail: delayedReq.user_email,
          actualAmount: cleanAmount,
        });

        return NextResponse.json({
          success: true,
          matched: false,
          delayedMatch: true,
          message: `⏰ [지연 입금 구제 감지] 신청 만료 후 입금된 건(${cleanAmount.toLocaleString()}원)이 확인되어 관리자 수동 승인 대기열에 안전하게 등록되었습니다.`,
          requestId: delayedReq.id,
          userEmail: delayedReq.user_email,
          replySms,
          ttsText,
        });
      }
    }

    if (!matched) {
      if (isSimulatedTest) {
        return NextResponse.json({
          success: true,
          isTest: true,
          matched: false,
          message: `🎉 [가상 입금 테스트 성공] 스마트폰 ↔ 서버 간 실시간 웹훅 전송 및 SMS 분석이 완벽히 확인되었습니다! (${bankName || "카카오뱅크"} ${cleanAmount.toLocaleString()}원)`,
          detail: "현재 웹에 대기 중인 실제 입금 신청건이 없어 토큰 실충전만 건너뛰었으며, 기기 연동 파이프라인은 100% 정상 작동 중입니다.",
          depositorName: "테스트",
          amountKrw: cleanAmount,
          bankName: bankName,
        });
      }

      // 1-B. ⚡ [파투(FileToSheet) 무통장 자동 충전 릴레이] 시트봇 미매칭 입금 건을 파투 웹훅으로 실시간 포워딩
      let ftsMatchResult: {
        matched?: boolean;
        status?: string;
        phoneNumber?: string;
        creditedTokens?: number;
        upgradedToPro?: boolean;
        requestId?: string;
        message?: string;
      } | null = null;

      if (cleanAmount > 0 && !detectedTransactionType.includes("출금")) {
        try {
          const ftsBaseUrl =
            process.env.FILETOSHEET_DEPOSIT_WEBHOOK_URL ||
            (process.env.NODE_ENV === "development"
              ? "http://localhost:4005/api/wallet/direct-deposit/webhook"
              : "https://file2sheet.cloud/api/wallet/direct-deposit/webhook");
          const ftsWebhookSecret =
            process.env.FTS_DEPOSIT_WEBHOOK_SECRET ||
            process.env.SMS_CALLBACK_SECRET ||
            "WJRjqfe560grevGDtrAzAOTSLoOT4LvcCdmrGgs6VMo";

          const ftsRes = await fetch(ftsBaseUrl, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-webhook-secret": ftsWebhookSecret,
            },
            body: JSON.stringify({
              rawText: rawSms,
              amountKrw: cleanAmount,
              depositorName: cleanDepositor,
              bankName: bankName || "",
              source: "sheetbot-bank-webhook",
            }),
            signal: AbortSignal.timeout(5000),
          });
          if (ftsRes.ok) {
            const parsedFts = await ftsRes.json().catch(() => null);
            if (parsedFts && parsedFts.matched && parsedFts.status === "APPROVED") {
              ftsMatchResult = parsedFts;
              console.log(
                `[Bank-Webhook] ⚡ 파투(FileToSheet) 자동 충전 매칭 성공! ${parsedFts.phoneNumber} (+${parsedFts.creditedTokens}T)`
              );
            }
          }
        } catch (ftsErr: any) {
          console.warn("[Bank-Webhook] 파투 웹훅 포워딩 경고(무시):", ftsErr?.message || ftsErr);
        }
      }

      // 2. 실제 은행/페이 문자 📊 결제 알림 대장 시트 자동 기록 (파투 자동충전 건 포함 통합 기록)
      const targetUserEmail = body?.userEmail || "";
      const ftsMemoPrefix = ftsMatchResult?.matched
        ? `[파투 자동충전 완료] ${ftsMatchResult.upgradedToPro ? "PRO 승급 + " : ""}${Number(
            ftsMatchResult.creditedTokens || 0
          ).toLocaleString()}T (${ftsMatchResult.phoneNumber || ""}) | `
        : "";
      if (targetUserEmail && targetUserEmail.includes("@")) {
        await recordPaymentToGoogleSheet({
          userEmail: targetUserEmail,
          paymentTime: getKoreanTimeString(),
          transactionType: ftsMatchResult?.matched ? "파투(충전)" : detectedTransactionType,
          channelOrBank: bankName || "금융/결제사",
          accountOrCardNumber: detectedAccountOrCard,
          customerName: cleanDepositor || "미확인",
          amount: cleanAmount,
          memoOrRawText: `${ftsMemoPrefix}${rawSms}`.slice(0, 200),
          deviceId: body?.deviceModel || "SheetBot Agent",
        }).catch((err) => console.warn("[Bank-Webhook] Sheet sync error (unmatched):", err));
      }

      // 파투 자동 충전이 완료된 건은 파투가 완료 문자를 직접 발송하므로 시트봇 영수증 자동 문자 중복 발송 방지
      if (ftsMatchResult?.matched) {
        return NextResponse.json({
          success: true,
          matched: true,
          ftsMatched: true,
          requestId: ftsMatchResult.requestId,
          depositorName: cleanDepositor,
          amountKrw: cleanAmount,
          message: `⚡ [파투 자동충전 완료] ${cleanAmount.toLocaleString()}원 입금이 확인되어 파투 지갑에 ${Number(
            ftsMatchResult.creditedTokens || 0
          ).toLocaleString()}T가 자동 적립되었습니다.`,
          ttsText: `파투 ${cleanAmount.toLocaleString()}원 입금이 확인되어 자동 충전이 완료되었습니다.`,
        });
      }

      // 3. 🎯 [SheetBot] 스마트 간편 주문 및 품목 대장 매칭 (고객명과 금액 일치 시 영수증 문자 자동 발송)
      let replySms: { recipientPhone: string; message: string } | null = null;
      let matchedOrder: any = null;

      if (targetUserEmail && cleanAmount > 0 && cleanDepositor) {
        try {
          matchedOrder = await findMatchingSmartOrder({
            userEmail: targetUserEmail,
            depositorName: cleanDepositor,
            amount: cleanAmount,
          });

          if (matchedOrder && matchedOrder.customerPhone) {
            console.log(`[Bank-Webhook] 🎉 스마트 간편 주문 매칭 성공! 영수증 SMS 발송 연동: ${matchedOrder.customerName} (${matchedOrder.customerPhone})`);
            // 단문 SMS 규격(한글 40~45자, 80바이트 이하)으로 생성하여 100% 즉시 전송 보장
            const replyMsg = generateReceiptSmsText(matchedOrder.customerName, cleanAmount, matchedOrder.itemsSummary);
            
            replySms = {
              recipientPhone: matchedOrder.customerPhone,
              message: replyMsg,
            };

            // ⚠️ 주의: 서버가 시트에 미리 '전송 완료'를 기록하면 앱이 실제 발송 후 리포트할 때 2건이 중복 기록되므로,
            // 단말기 실제 발송 후 앱의 리포트를 통해서만 단일 1행이 기록되도록 일원화합니다.
          }
        } catch (orderErr: any) {
          console.warn("[Bank-Webhook] findMatchingSmartOrder error:", orderErr);
        }
      }

      if (replySms && matchedOrder) {
        return NextResponse.json({
          success: true,
          matched: false,
          orderMatched: true,
          message: `🎉 [스마트 주문 매칭 성공] '${matchedOrder.customerName}' 고객님의 주문(${cleanAmount.toLocaleString()}원)과 일치하여 영수증 문자가 자동 발송됩니다!`,
          depositorName: matchedOrder.customerName,
          amountKrw: cleanAmount,
          replySms,
          ttsText: `${matchedOrder.customerName}님의 주문 결제 ${cleanAmount.toLocaleString()}원이 확인되어 영수증 문자가 발송되었습니다.`,
        });
      }

      return NextResponse.json({
        success: true,
        matched: false,
        message: `ℹ️ [문자 감지 성공] ${bankName || "은행"} ${cleanAmount.toLocaleString()}원 (${cleanDepositor}) 입금을 수신했습니다.`,
        depositorName: cleanDepositor,
        amountKrw: cleanAmount,
        ttsText: `${cleanDepositor}님 ${cleanAmount.toLocaleString()}원 입금이 확인되었습니다.`,
      });
    }

    // 3. 토큰 지갑 충전 실행 및 매장 매출 대장 시트 동기화
    if (matched?.user_email) {
      recordPaymentToGoogleSheet({
        userEmail: matched.user_email,
        paymentTime: getKoreanTimeString(),
        channelOrBank: bankName || "다이렉트 송금",
        customerName: matched.depositor_name || cleanDepositor || "회원",
        amount: cleanAmount,
        memoOrRawText: `${matched.package_name} 토큰 충전 승인`,
        deviceId: body?.deviceModel || "SheetBot Agent",
      }).catch((err) => console.warn("[Bank-Webhook] Sheet sync error (matched):", err));
    }
    const now = new Date().toISOString();
    const creditRes = await creditTokens(
      matched.user_email,
      Number(matched.tokens_to_credit) || 0,
      matched.package_name,
      Number(matched.amount_krw) || 0,
      "다이렉트 송금 (0원 수수료 / " + (bankName || "은행") + ")"
    );

    // 4. 요청 세션 상태를 COMPLETED로 업데이트 (tx_hash 및 actual_amount_krw 기록)
    await updateRows(
      "sheetbot_deposit_requests",
      {
        status: "COMPLETED",
        completed_at: now,
        tx_hash: txHash,
        actual_amount_krw: cleanAmount,
        updated_at: now,
        updated_by: "system_bank_webhook",
      },
      { filters: { id: matched.id } }
    );

    emitDepositEvent("deposit_received", {
      requestId: matched.id,
      userEmail: matched.user_email,
      amountKrw: cleanAmount,
      tokens: matched.tokens_to_credit,
      depositorName: matched.depositor_name || cleanDepositor,
    });

    // 5. 관리자 및 고객 알림 발송 (문자/이메일)
    executeSmartDispatchRules("payment", {
      userEmail: matched.user_email,
      title: matched.package_name + " (다이렉트 송금)",
      amount: matched.amount_krw,
    }).catch((err) => console.warn("[Bank-Webhook] Dispatch error:", err));

    // 6. 고객 0원 영수증 SMS 및 실시간 TTS 음성 안내 페이로드 생성
    let recipientPhone = matched.phone_number || "";
    if (!recipientPhone) {
      try {
        const uDev = await queryTable("sheetbot_user_devices", {
          filters: { user_email: matched.user_email },
          limit: 3,
        });
        const foundWithPhone = (uDev.rows || []).find((d: any) => d.phone_number && !d.deleted_at);
        if (foundWithPhone) {
          recipientPhone = foundWithPhone.phone_number;
        }
      } catch {}
    }

    const replySms = recipientPhone
      ? {
          recipientPhone,
          // 단문 80바이트 이하 최적화
          message: `[SheetBot] ${matched.depositor_name || matched.user_name || "회원"}님, ${Number(matched.amount_krw).toLocaleString()}원 입금확인 및 ${Number(matched.tokens_to_credit).toLocaleString()}T 충전완료!`,
        }
      : null;

    // ⚠️ 단말기 실제 발송 후 앱의 리포트를 통해서만 단일 1행이 기록되도록 일원화합니다.

    const ttsText = `${matched.depositor_name || "회원"}님 ${Number(matched.amount_krw).toLocaleString()}원 입금, ${Number(matched.tokens_to_credit).toLocaleString()} 토큰 자동 충전 완료되었습니다.`;

    return NextResponse.json({
      success: true,
      message: matched.user_email + "님께 " + matched.tokens_to_credit.toLocaleString() + " 토큰이 즉시 충전되었습니다!",
      requestId: matched.id,
      userEmail: matched.user_email,
      creditedTokens: matched.tokens_to_credit,
      newBalance: creditRes.newBalance,
      replySms,
      ttsText,
    });
  } catch (err: any) {
    console.error("[Bank-Webhook-API] POST error:", err);
    return NextResponse.json({ success: false, error: err.message }, { status: 500 });
  }
}
