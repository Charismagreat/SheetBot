import { NextRequest } from "next/server";
import { getCurrentUserEmail } from "@/lib/auth";
import { queryTable } from "@/lib/egdesk-helpers";

/**
 * 🛡️ 시트봇 공통 API 인증 · Rate Limit · 입력 길이 제한 가드
 * - 모든 /api/user/* 라우트에서 일관된 보안 정책을 강제하기 위한 단일 진실 공급원(SSOT)
 */

const DEFAULT_WINDOW_MS = 60_000;
const DEFAULT_MAX_REQ = 25;
const rateLimitBuckets = new Map<string, { count: number; resetAt: number }>();

/**
 * 인메모리 고정 윈도우 Rate Limit 검사
 */
export function checkApiRateLimit(
  identity: string,
  maxRequests: number = DEFAULT_MAX_REQ,
  windowMs: number = DEFAULT_WINDOW_MS
): boolean {
  const now = Date.now();
  // 메모리 누수 방지: 버킷이 과도하게 커지면 만료 항목 정리
  if (rateLimitBuckets.size > 2000) {
    for (const [k, v] of rateLimitBuckets.entries()) {
      if (now > v.resetAt) rateLimitBuckets.delete(k);
    }
  }

  const bucket = rateLimitBuckets.get(identity);
  if (!bucket || now > bucket.resetAt) {
    rateLimitBuckets.set(identity, { count: 1, resetAt: now + windowMs });
    return true;
  }
  if (bucket.count >= maxRequests) return false;
  bucket.count += 1;
  return true;
}

/**
 * 문자열 입력 최대 길이 제한 (프롬프트 인젝션 · 토큰 폭탄 방어)
 */
export function clampInputText(value: unknown, maxLen: number): string {
  return String(value ?? "").trim().slice(0, maxLen);
}

/**
 * 🛡️ 시트봇 엄격 인증 이메일 식별 (Strict Mode — 관계 코파일럿 등 민감 API용)
 * 1순위: NextAuth 공식 로그인 세션 (바디/쿼리 이메일 덮어쓰기 원천 차단)
 * 2순위: 모바일 에이전트 API 키 (x-sheetbot-api-key / Authorization: Bearer) DB 일치 검증
 * 3순위: 모바일 에이전트 기기 ID (x-sheetbot-device-id) DB 등록 디바이스 일치 검증
 */
export async function resolveStrictUserEmail(
  req: NextRequest,
  fallbackEmail?: string
): Promise<string | null> {
  const sessionEmail = await getCurrentUserEmail(req).catch(() => null);
  if (sessionEmail) return sessionEmail.toLowerCase().trim();

  const candidateEmail = (
    req.headers.get("x-sheetbot-user-email") ||
    fallbackEmail ||
    ""
  )
    .toLowerCase()
    .trim();
  if (!candidateEmail || !candidateEmail.includes("@")) return null;

  const apiKeyHeader =
    req.headers.get("x-sheetbot-api-key") ||
    req.headers.get("authorization")?.replace(/^Bearer\s+/i, "").trim();
  if (apiKeyHeader) {
    const keyRes = await queryTable("sheetbot_user_api_keys", {
      filters: { user_email: candidateEmail, api_key: apiKeyHeader },
      limit: 1,
    }).catch(() => ({ rows: [] }));
    if ((keyRes.rows || []).some((r: any) => !r.deleted_at && r.status !== "REVOKED")) {
      return candidateEmail;
    }
  }

  const deviceIdHeader = (req.headers.get("x-sheetbot-device-id") || "").trim();
  if (deviceIdHeader) {
    const devRes = await queryTable("sheetbot_user_devices", {
      filters: { user_email: candidateEmail, device_id: deviceIdHeader },
      limit: 1,
    }).catch(() => ({ rows: [] }));
    if ((devRes.rows || []).some((d: any) => !d.deleted_at)) {
      return candidateEmail;
    }
  }

  return null;
}

/**
 * 🛡️ 시트봇 세션 우선 이메일 식별 (하위 호환 모바일 라우트용: calls/summary, messages/email 등)
 * - 브라우저 세션이 있으면 무조건 세션 이메일을 반환하여 스푸핑 차단
 * - 세션이 없는 모바일 에이전트 요청만 fallbackEmail / x-sheetbot-user-email 허용
 */
export async function resolveSessionFirstEmail(
  req: NextRequest,
  fallbackEmail?: string
): Promise<string> {
  const sessionEmail = await getCurrentUserEmail(req).catch(() => null);
  if (sessionEmail) return sessionEmail.toLowerCase().trim();

  const candidate =
    fallbackEmail && fallbackEmail.includes("@")
      ? fallbackEmail
      : req.headers.get("x-sheetbot-user-email") || "";
  return candidate.includes("@") ? candidate.toLowerCase().trim() : "";
}
