import { NextRequest, NextResponse } from "next/server";
import { getKoreanTimeString } from "@/lib/date-utils";

export interface TunnelDisconnectLogEntry {
  id: string;
  at: string;
  method: string;
  path: string;
  status: number;
  elapsedMs: number;
  error: string;
  requestId?: string;
  tunnelId?: string;
  message?: string;
  pagePath?: string;
  retried?: boolean;
  retrySucceeded?: boolean;
  userAgent?: string;
  receivedAt: string;
}

const MAX_LOGS = 100;

const g = globalThis as typeof globalThis & {
  __sheetbotTunnelDisconnectLogs?: TunnelDisconnectLogEntry[];
};

function getLogStore(): TunnelDisconnectLogEntry[] {
  if (!g.__sheetbotTunnelDisconnectLogs) {
    g.__sheetbotTunnelDisconnectLogs = [];
  }
  return g.__sheetbotTunnelDisconnectLogs;
}

/**
 * GET /api/debug/tunnel-log
 * 최근 sheetbot.cloud에서 발생한 tunnel_disconnect / 502~504 오류 요청 목록 및 엔드포인트별 통계 조회
 */
export async function GET(req: NextRequest) {
  const store = getLogStore();
  const limitParam = Number(req.nextUrl.searchParams.get("limit") || 50);
  const limit = Number.isFinite(limitParam) && limitParam > 0 ? Math.min(limitParam, MAX_LOGS) : 50;

  const byEndpoint = new Map<
    string,
    { endpoint: string; count: number; totalMs: number; maxMs: number; lastAt: string; lastError: string }
  >();

  for (const item of store) {
    const cleanPath = String(item.path || "").split("?")[0];
    const key = `${item.method} ${cleanPath}`;
    const prev = byEndpoint.get(key) || {
      endpoint: key,
      count: 0,
      totalMs: 0,
      maxMs: 0,
      lastAt: item.at,
      lastError: item.error,
    };
    prev.count += 1;
    prev.totalMs += Number(item.elapsedMs || 0);
    prev.maxMs = Math.max(prev.maxMs, Number(item.elapsedMs || 0));
    byEndpoint.set(key, prev);
  }

  const summaryByEndpoint = Array.from(byEndpoint.values())
    .map((s) => ({
      endpoint: s.endpoint,
      count: s.count,
      avgElapsedMs: s.count > 0 ? Math.round(s.totalMs / s.count) : 0,
      maxElapsedMs: s.maxMs,
      lastAt: s.lastAt,
      lastError: s.lastError,
    }))
    .sort((a, b) => b.count - a.count || b.maxElapsedMs - a.maxElapsedMs);

  return NextResponse.json({
    success: true,
    service: "SheetBot",
    totalCaptured: store.length,
    summaryByEndpoint,
    recentLogs: store.slice(0, limit),
  });
}

/**
 * POST /api/debug/tunnel-log
 * 브라우저 전역 fetch 모니터가 감지한 tunnel_disconnect / 502~504 오류 내역을 보고받아 저장합니다.
 */
export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => ({}));
    const rawEntries: any[] = Array.isArray(body?.entries)
      ? body.entries
      : body?.path
      ? [body]
      : [];

    if (rawEntries.length === 0) {
      return NextResponse.json({ success: false, error: "entries가 필요합니다." }, { status: 400 });
    }

    const store = getLogStore();
    const nowKst = getKoreanTimeString();
    const ua = String(req.headers.get("user-agent") || "").slice(0, 140);

    let added = 0;
    for (const raw of rawEntries.slice(0, 20)) {
      const id = String(raw.id || `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`);
      if (store.some((s) => s.id === id)) continue;

      const entry: TunnelDisconnectLogEntry = {
        id,
        at: String(raw.at || nowKst),
        method: String(raw.method || "GET").toUpperCase(),
        path: String(raw.path || "").slice(0, 300),
        status: Number(raw.status || 0),
        elapsedMs: Math.round(Number(raw.elapsedMs || 0)),
        error: String(raw.error || "tunnel_disconnect").slice(0, 80),
        requestId: raw.requestId ? String(raw.requestId).slice(0, 80) : undefined,
        tunnelId: raw.tunnelId ? String(raw.tunnelId).slice(0, 80) : undefined,
        message: raw.message ? String(raw.message).slice(0, 200) : undefined,
        pagePath: raw.pagePath ? String(raw.pagePath).slice(0, 120) : undefined,
        retried: Boolean(raw.retried),
        retrySucceeded: typeof raw.retrySucceeded === "boolean" ? raw.retrySucceeded : undefined,
        userAgent: ua,
        receivedAt: nowKst,
      };

      store.unshift(entry);
      added++;
      console.warn(
        `[SheetBot:TunnelDisconnect] ${entry.method} ${entry.path} | status=${entry.status} | ${entry.elapsedMs}ms | err=${entry.error} | reqId=${entry.requestId || "-"} | page=${entry.pagePath || "-"} | retry=${entry.retried ? (entry.retrySucceeded ? "OK" : "FAIL") : "NO"}`
      );
    }

    if (store.length > MAX_LOGS) {
      store.length = MAX_LOGS;
    }

    return NextResponse.json({ success: true, added, totalCaptured: store.length });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err?.message || "로그 저장 실패" },
      { status: 500 }
    );
  }
}

export async function DELETE() {
  const store = getLogStore();
  store.length = 0;
  return NextResponse.json({ success: true, cleared: true });
}
