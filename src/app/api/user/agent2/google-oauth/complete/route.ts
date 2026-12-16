export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { encode } from "next-auth/jwt";
import { queryTable, insertRows, updateRows, getServerEgdeskApiUrl } from "@/lib/egdesk-helpers";
import { setupDatabase } from "@/lib/setup-db";
import { getOrCreateUserWallet, processReferralReward } from "@/lib/token-wallet";
import { syncVisitorSessionToUser } from "@/lib/api-keys";
import { EGDESK_CONFIG } from "../../../../../../../egdesk.config";
import crypto from "crypto";

// 60초 1회용 code 교환 멱등성 캐시 (모바일 브라우저 중복 호출 / StrictMode 시 "Invalid or expired visitor login code" 원천 방지)
const recentCodeExchanges = new Map<string, { sessionId: string; ts: number }>();
const inFlightCodeExchanges = new Map<string, Promise<string>>();

export function recordVisitorCodeExchange(code: string, sessionId: string) {
  if (!code || !sessionId) return;
  recentCodeExchanges.set(code, { sessionId, ts: Date.now() });
  if (recentCodeExchanges.size > 200) {
    const now = Date.now();
    for (const [k, v] of recentCodeExchanges.entries()) {
      if (now - v.ts > 120_000) recentCodeExchanges.delete(k);
    }
  }
}

export function getCachedVisitorCodeExchange(code: string): string | null {
  const hit = recentCodeExchanges.get(code);
  if (hit && Date.now() - hit.ts < 120_000) {
    return hit.sessionId;
  }
  return null;
}

function resolveClientIp(req: NextRequest): string | undefined {
  const xff = req.headers.get("x-forwarded-for");
  if (xff) {
    const first = xff.split(",")[0]?.trim();
    if (first) return first;
  }
  const realIp = req.headers.get("x-real-ip");
  if (realIp?.trim()) return realIp.trim();
  return undefined;
}

async function exchangeOneTimeCode(req: NextRequest, code: string, siteOrigin: string): Promise<{ sessionId: string; error?: string }> {
  const cached = getCachedVisitorCodeExchange(code);
  if (cached) {
    return { sessionId: cached };
  }

  const existingPromise = inFlightCodeExchanges.get(code);
  if (existingPromise) {
    const sid = await existingPromise.catch(() => "");
    if (sid) return { sessionId: sid };
  }

  const task = (async () => {
    const apiUrl = getServerEgdeskApiUrl();
    const clientIp = resolveClientIp(req);

    const attemptConfigs: Array<{ baseUrl: string; includeIp: boolean; origin: string }> = [
      { baseUrl: apiUrl, includeIp: true, origin: siteOrigin },
      { baseUrl: apiUrl, includeIp: false, origin: siteOrigin },
      { baseUrl: apiUrl, includeIp: true, origin: "https://tunneling-service.onrender.com" },
    ];

    let lastError = "세션 교환에 실패했습니다.";
    for (const cfg of attemptConfigs) {
      try {
        const apiKey =
          process.env.EGDESK_SITE_KEY?.trim() ||
          process.env.NEXT_PUBLIC_EGDESK_API_KEY?.trim() ||
          EGDESK_CONFIG.apiKey ||
          "";
        const headers: Record<string, string> = {
          "Content-Type": "application/json",
          Origin: cfg.origin,
          "X-Visitor-Origin": cfg.origin,
        };
        if (apiKey) headers["X-Api-Key"] = apiKey;
        if (cfg.includeIp && clientIp) {
          headers["X-EGDesk-Visitor-Client-Ip"] = clientIp;
          headers["X-Forwarded-For"] = clientIp;
        }

        const exRes = await fetch(`${cfg.baseUrl}/visitor-auth/tools/call`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            tool: "exchange",
            arguments: {
              code,
              visitorOrigin: cfg.origin,
            },
          }),
          signal: AbortSignal.timeout(12_000),
        });

        const exJson: any = await exRes.json().catch(() => null);
        const exText = exJson?.result?.content?.[0]?.text;
        const exParsed = exText ? JSON.parse(exText) : exJson?.result || exJson;
        const sid = String(exParsed?.sessionId || "").trim();
        if (sid) {
          recordVisitorCodeExchange(code, sid);
          return sid;
        }
        if (exParsed?.error || exJson?.error) {
          lastError = String(exParsed?.error || exJson?.error);
        }
      } catch (e: any) {
        if (e?.message) lastError = e.message;
      }
    }
    throw new Error(lastError);
  })();

  inFlightCodeExchanges.set(code, task);
  try {
    const sessionId = await task;
    return { sessionId };
  } catch (err: any) {
    return { sessionId: "", error: err?.message || "세션 교환에 실패했습니다." };
  } finally {
    inFlightCodeExchanges.delete(code);
  }
}

/**
 * POST /api/user/agent2/google-oauth/complete
 * 모바일 브라우저(/auth/mobile-callback)에서 전달된 1회용 EGDesk OAuth code 또는 visitorSessionId를 받아
 * DB(sheetbot_users, sheetbot_user_api_keys)에 즉시 동기화한 뒤
 * 앱 복귀용 딥링크(sheetbot://pair?...&sid=...)를 반환합니다.
 */
export async function POST(req: NextRequest) {
  try {
    await setupDatabase().catch(() => {});
    const body = await req.json().catch(() => ({}));
    const code = String(body.code || "").trim();
    const preExchangedSid = String(body.visitorSessionId || "").trim();
    const refCode = String(body.ref || "").trim();
    const emailHint = String(body.email || "").toLowerCase().trim();

    if (!code && !preExchangedSid) {
      return NextResponse.json(
        { success: false, error: "인증 코드(code) 또는 세션 ID가 누락되었습니다." },
        { status: 400 }
      );
    }

    const siteOrigin = "https://sheetbot.cloud";
    const apiUrl = getServerEgdeskApiUrl();
    const clientIp = resolveClientIp(req);

    // 1. visitorSessionId 확정 (브라우저에서 선교환된 세션이 있으면 즉시 사용, 없으면 서버에서 교환)
    let sessionId = preExchangedSid;
    let exchangeError = "";

    if (sessionId && code) {
      recordVisitorCodeExchange(code, sessionId);
    }

    if (!sessionId && code) {
      const ex = await exchangeOneTimeCode(req, code, siteOrigin);
      sessionId = ex.sessionId;
      exchangeError = ex.error || "";
    }

    if (!sessionId) {
      return NextResponse.json(
        { success: false, error: exchangeError || "세션 교환에 실패했습니다." },
        { status: 400 }
      );
    }

    // 2. visitor-google status로 로그인된 이메일 및 프로필 조회
    const statusApiKey =
      process.env.EGDESK_SITE_KEY?.trim() ||
      process.env.NEXT_PUBLIC_EGDESK_API_KEY?.trim() ||
      EGDESK_CONFIG.apiKey ||
      "";
    const statusHeaders: Record<string, string> = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${sessionId}`,
      Origin: siteOrigin,
      "X-Visitor-Origin": siteOrigin,
    };
    if (statusApiKey) statusHeaders["X-Api-Key"] = statusApiKey;
    if (clientIp) {
      statusHeaders["X-EGDesk-Visitor-Client-Ip"] = clientIp;
    }

    const statusRes = await fetch(`${apiUrl}/visitor-google/tools/call`, {
      method: "POST",
      headers: statusHeaders,
      body: JSON.stringify({ tool: "status", arguments: {} }),
      signal: AbortSignal.timeout(12_000),
    });

    const statusJson: any = await statusRes.json().catch(() => null);
    const statusText = statusJson?.result?.content?.[0]?.text;
    const statusParsed = statusText ? JSON.parse(statusText) : statusJson?.result || statusJson;

    const cleanEmail = String(statusParsed?.email || emailHint || "").toLowerCase().trim();
    if (!cleanEmail || !cleanEmail.includes("@")) {
      return NextResponse.json(
        { success: false, error: "Google 계정 이메일을 확인할 수 없습니다." },
        { status: 400 }
      );
    }

    const name = String(statusParsed?.name || cleanEmail.split("@")[0]).trim();
    const image = String(
      statusParsed?.picture || "https://lh3.googleusercontent.com/a/default-user=s96-c"
    ).trim();
    const userId = `google_${cleanEmail.replace(/[^a-zA-Z0-9]/g, "_")}`;
    const now = new Date().toISOString();

    // 3. sheetbot_users 및 sheetbot_user_api_keys에 visitor_session_id 동기(Synchronous) 저장
    const existingUserRes = await queryTable("sheetbot_users", {
      filters: { email: cleanEmail },
      limit: 1,
    }).catch(() => ({ rows: [] }));

    const existingUser = (existingUserRes.rows || []).find((r: any) => !r.deleted_at);
    if (existingUser) {
      await updateRows(
        "sheetbot_users",
        {
          last_login_at: now,
          updated_at: now,
          name: name || existingUser.name,
          visitor_session_id: sessionId,
        },
        { filters: { id: String(existingUser.id) } }
      ).catch((err) => console.warn("[MobileGoogleOAuth] user update warning:", err));
    } else {
      await insertRows("sheetbot_users", [
        {
          id: userId,
          uuid: crypto.randomUUID(),
          email: cleanEmail,
          name,
          role: "USER",
          status: "ACTIVE",
          tier: "FREE",
          created_at: now,
          last_login_at: now,
          updated_at: now,
          visitor_session_id: sessionId,
        },
      ]).catch((err) => console.warn("[MobileGoogleOAuth] user insert warning:", err));
    }

    await syncVisitorSessionToUser(cleanEmail, sessionId).catch(() => {});
    await getOrCreateUserWallet(cleanEmail).catch(() => {});

    if (refCode && refCode.length >= 2) {
      const ip = clientIp || "";
      await processReferralReward({
        inviterCodeOrEmail: refCode,
        inviteeEmail: cleanEmail,
        deviceId: `mobile_oauth_${cleanEmail}`,
        ipAddress: ip,
        channel: "MOBILE_AGENT",
      }).catch(() => {});
    }

    // 4. 앱 복귀용 페어링 토큰/핀코드 및 sheetbot://pair 딥링크 생성
    const secretKey = process.env.NEXTAUTH_SECRET || "sheetbot-agent2-secret-key-2026";
    const todayStr = new Date().toISOString().slice(0, 10);
    const pairToken = crypto
      .createHmac("sha256", secretKey)
      .update(`${cleanEmail}-${todayStr}`)
      .digest("hex")
      .slice(0, 16);

    const pinHash = crypto.createHash("md5").update(`${cleanEmail}-${pairToken}`).digest("hex");
    const pinCode = "SB-" + ((parseInt(pinHash.slice(0, 6), 16) % 900000) + 100000);

    const deepLinkUri = `sheetbot://pair?email=${encodeURIComponent(cleanEmail)}&token=${encodeURIComponent(pairToken)}&pin=${encodeURIComponent(pinCode)}&sid=${encodeURIComponent(sessionId)}`;

    // 5. NextAuth 쿠키 + egdesk_visitor_session 쿠키 발급하여 웹 대시보드 접근도 즉시 허용
    const jwtSecret = process.env.NEXTAUTH_SECRET || "sheetbot_secret_2026_default_key_32chars";
    const maxAge = 30 * 24 * 60 * 60;
    const sessionToken = await encode({
      token: { id: userId, sub: userId, name, email: cleanEmail, picture: image },
      secret: jwtSecret,
      maxAge,
    });

    const response = NextResponse.json({
      success: true,
      email: cleanEmail,
      name,
      visitorSessionId: sessionId,
      token: pairToken,
      pinCode,
      deepLinkUri,
    });

    const cookieOptions = {
      path: "/",
      maxAge,
      httpOnly: true,
      sameSite: "lax" as const,
      secure: false,
    };
    response.cookies.set("next-auth.session-token", sessionToken, cookieOptions);
    response.cookies.set("__Secure-next-auth.session-token", sessionToken, {
      ...cookieOptions,
      secure: true,
    });
    response.cookies.set("egdesk_visitor_session", sessionId, {
      path: "/",
      maxAge,
      httpOnly: false,
      sameSite: "lax",
    });

    return response;
  } catch (err: any) {
    console.error("[MobileGoogleOAuth-Complete] Error:", err);
    return NextResponse.json(
      { success: false, error: err?.message || "모바일 Google 연동 처리 중 오류가 발생했습니다." },
      { status: 500 }
    );
  }
}
