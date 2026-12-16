export const dynamic = "force-dynamic";
export const runtime = "nodejs";

import { NextRequest } from "next/server";
import { getCurrentUserEmail } from "@/lib/auth";
import { realtimeHub, RealtimeTopic } from "@/lib/realtime-hub";

const ALLOWED_TOPICS = new Set<RealtimeTopic>([
  "all",
  "deposit",
  "sms",
  "schedules",
  "projects",
  "wallet",
]);

/**
 * GET /api/realtime/stream
 * SheetBot 전역 실시간 Server-Sent Events (SSE) 엔드포인트
 * - 무인증 /api/egdesk/user-data/sse 대신 로그인 세션을 검증한 뒤
 *   서버 단일 업스트림 허브(realtimeHub)를 통해 변경 알림(테이블명·액션)만 전달합니다.
 */
export async function GET(req: NextRequest) {
  const userEmail = await getCurrentUserEmail(req);
  if (!userEmail) {
    return new Response(JSON.stringify({ error: "인증이 필요합니다." }), {
      status: 401,
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      },
    });
  }

  const rawTopic = (req.nextUrl.searchParams.get("topic") || "all").trim() as RealtimeTopic;
  const topic: RealtimeTopic = ALLOWED_TOPICS.has(rawTopic) ? rawTopic : "all";

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      realtimeHub.registerClient(controller, req.signal, {
        userEmail,
        topic,
      });
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
