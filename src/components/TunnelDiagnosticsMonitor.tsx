"use client";

import { useEffect } from "react";
import { getEgdeskBasePath } from "@/lib/api";

const STORAGE_KEY = "sb_tunnel_error_logs_v1";
const PENDING_FLUSH_KEY = "sb_tunnel_error_pending_v1";
const MAX_LOCAL_LOGS = 30;

interface ClientTunnelErrorEntry {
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
}

function formatNowKst(): string {
  try {
    return new Date().toLocaleString("sv-SE", { timeZone: "Asia/Seoul" });
  } catch {
    return new Date().toISOString();
  }
}

function readLogs(key: string): ClientTunnelErrorEntry[] {
  try {
    const raw = window.localStorage.getItem(key);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeLogs(key: string, items: ClientTunnelErrorEntry[]) {
  try {
    window.localStorage.setItem(key, JSON.stringify(items.slice(0, MAX_LOCAL_LOGS)));
  } catch {}
}

const DEFAULT_SHEETBOT_TITLE = "SheetBot (시트봇) - 구글 시트 AI 업무 자동화";

/**
 * SheetBot 전역 fetch 모니터:
 * - apiFetch / 일반 fetch 구분 없이 모든 요청에서 발생하는 `tunnel_disconnect` 및 502/503/504를 감지해
 *   정확한 메서드·URL·경과시간(ms)·request_id·화면 경로를 localStorage 및 서버(/api/debug/tunnel-log)에 기록합니다.
 * - 멱등 GET 요청이 retryable 터널 오류로 끊기면 1.2초 후 1회 자동 재시도합니다.
 * - EGDesk 터널 셸(iframe) 환경에서 브라우저 탭 타이틀이 'EGDesk'로 고정되는 현상을 방지하고 최상위 탭 타이틀을 동기화합니다.
 */
export default function TunnelDiagnosticsMonitor() {
  // 🌐 브라우저 최상위 탭 타이틀 동기화 (EGDesk 터널 부트스트랩 셸 기본 타이틀 'EGDesk' 잔존 방지)
  useEffect(() => {
    if (typeof window === "undefined" || typeof document === "undefined") return;
    const syncTopTitle = () => {
      const cur = (document.title || "").trim();
      const resolved = !cur || cur === "EGDesk" ? DEFAULT_SHEETBOT_TITLE : cur;
      if (document.title !== resolved) {
        document.title = resolved;
      }
      try {
        if (window.top && window.top !== window && window.top.document) {
          if (window.top.document.title !== resolved) {
            window.top.document.title = resolved;
          }
        }
      } catch {
        // cross-origin iframe인 경우 무시
      }
    };

    syncTopTitle();
    const timer = window.setTimeout(syncTopTitle, 300);

    const titleEl = document.querySelector("title");
    const observer =
      titleEl && typeof MutationObserver !== "undefined"
        ? new MutationObserver(() => syncTopTitle())
        : null;
    if (titleEl && observer) {
      observer.observe(titleEl, { childList: true, characterData: true, subtree: true });
    }

    return () => {
      window.clearTimeout(timer);
      observer?.disconnect();
    };
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const w = window as any;
    if (w.__sheetbotFetchDiagInstalled) return;
    w.__sheetbotFetchDiagInstalled = true;

    const nativeFetch = window.fetch.bind(window);
    let flushInFlight = false;

    const recordError = (entry: ClientTunnelErrorEntry) => {
      const existing = readLogs(STORAGE_KEY);
      existing.unshift(entry);
      writeLogs(STORAGE_KEY, existing);

      const pending = readLogs(PENDING_FLUSH_KEY);
      pending.unshift(entry);
      writeLogs(PENDING_FLUSH_KEY, pending);

      console.error(
        `[SheetBot:TunnelDisconnect] ${entry.method} ${entry.path} (${entry.status}, ${entry.elapsedMs}ms) reqId=${entry.requestId || "-"}`,
        entry
      );
    };

    const flushPending = async () => {
      if (flushInFlight) return;
      const pending = readLogs(PENDING_FLUSH_KEY);
      if (pending.length === 0) return;

      flushInFlight = true;
      try {
        const basePath = getEgdeskBasePath();
        const endpoint = `${basePath}/api/debug/tunnel-log`;
        const res = await nativeFetch(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "same-origin",
          body: JSON.stringify({ entries: pending }),
        });
        if (res.ok) {
          writeLogs(PENDING_FLUSH_KEY, []);
        }
      } catch {
        // 다음 정상 요청 시 재전송
      } finally {
        flushInFlight = false;
      }
    };

    w.__sheetbotTunnelLogs = () => readLogs(STORAGE_KEY);

    const inspectResponse = async (res: Response) => {
      const isGateway = res.status === 502 || res.status === 503 || res.status === 504;
      if (res.ok && !isGateway) {
        return { isTunnelError: false, errorCode: "", retryable: false };
      }
      if (res.status >= 500 || res.status === 0) {
        try {
          const text = await res.clone().text();
          if (text.includes("tunnel_disconnect") || text.includes("Tunnel connection dropped")) {
            let parsed: any = {};
            try {
              parsed = JSON.parse(text);
            } catch {}
            return {
              isTunnelError: true,
              errorCode: String(parsed?.error || "tunnel_disconnect"),
              retryable: parsed?.retryable !== false,
              requestId: parsed?.request_id,
              tunnelId: parsed?.tunnel_id,
              message: parsed?.message,
            };
          }
          if (isGateway) {
            return {
              isTunnelError: true,
              errorCode: `http_${res.status}`,
              retryable: true,
              message: text.slice(0, 160),
            };
          }
        } catch {
          if (isGateway) {
            return { isTunnelError: true, errorCode: `http_${res.status}`, retryable: true };
          }
        }
      }
      return { isTunnelError: false, errorCode: "", retryable: false };
    };

    window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const urlStr =
        typeof input === "string"
          ? input
          : input instanceof URL
          ? input.toString()
          : input?.url || "";

      // 외부 도메인이나 자기 자신 디버그 로거는 건드리지 않음
      const isSameOriginOrRelative =
        urlStr.startsWith("/") || urlStr.startsWith(window.location.origin);
      if (!isSameOriginOrRelative || urlStr.includes("/api/debug/tunnel-log")) {
        return nativeFetch(input, init);
      }

      const method = String(
        init?.method || (typeof input !== "string" && !(input instanceof URL) ? input.method : "GET") || "GET"
      ).toUpperCase();
      const cleanPath = urlStr.replace(window.location.origin, "");
      const pagePath = window.location.pathname;
      const startMs = typeof performance !== "undefined" ? performance.now() : Date.now();

      try {
        const res = await nativeFetch(input, init);
        const elapsedMs = Math.round(
          (typeof performance !== "undefined" ? performance.now() : Date.now()) - startMs
        );
        const diag = await inspectResponse(res);

        if (!diag.isTunnelError) {
          if (readLogs(PENDING_FLUSH_KEY).length > 0) {
            void flushPending();
          }
          return res;
        }

        // SSE 스트림(/sse, /realtime)이나 abort된 요청은 자동 재시도 제외
        const isStream = cleanPath.includes("/sse") || cleanPath.includes("/realtime");
        const canAutoRetry =
          method === "GET" && diag.retryable && !isStream && !init?.signal?.aborted;
        let finalRes = res;
        let retrySucceeded: boolean | undefined = undefined;

        if (canAutoRetry) {
          await new Promise((resolve) => setTimeout(resolve, 1200));
          try {
            const retryRes = await nativeFetch(input, init);
            const retryDiag = await inspectResponse(retryRes);
            retrySucceeded = !retryDiag.isTunnelError && retryRes.ok;
            finalRes = retryRes;
          } catch {
            retrySucceeded = false;
          }
        }

        recordError({
          id: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          at: formatNowKst(),
          method,
          path: cleanPath,
          status: res.status,
          elapsedMs,
          error: diag.errorCode,
          requestId: diag.requestId,
          tunnelId: diag.tunnelId,
          message: diag.message,
          pagePath,
          retried: canAutoRetry,
          retrySucceeded,
        });

        if (retrySucceeded) {
          void flushPending();
        }

        return finalRes;
      } catch (err: any) {
        const elapsedMs = Math.round(
          (typeof performance !== "undefined" ? performance.now() : Date.now()) - startMs
        );
        if (err?.name !== "AbortError") {
          recordError({
            id: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
            at: formatNowKst(),
            method,
            path: cleanPath,
            status: 0,
            elapsedMs,
            error: "network_fetch_error",
            message: String(err?.message || "Failed to fetch").slice(0, 160),
            pagePath,
            retried: false,
          });
        }
        throw err;
      }
    };

    // 페이지 진입 시 이전 세션에서 미전송된 로그가 있으면 바로 서버에 보고
    if (readLogs(PENDING_FLUSH_KEY).length > 0) {
      void flushPending();
    }
  }, []);

  return null;
}
