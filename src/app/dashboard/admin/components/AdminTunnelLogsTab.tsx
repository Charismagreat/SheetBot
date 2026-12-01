"use client";

import React, { useCallback, useEffect, useState } from "react";
import {
  RefreshCw,
  Trash2,
  Copy,
  Check,
  AlertTriangle,
  Activity,
  Clock,
  ShieldCheck,
  WifiOff,
  X,
} from "lucide-react";
import { apiFetch } from "@/lib/api";

interface EndpointSummary {
  endpoint: string;
  count: number;
  avgElapsedMs: number;
  maxElapsedMs: number;
  lastAt: string;
  lastError: string;
}

interface TunnelLogItem {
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

interface TunnelLogResponse {
  success: boolean;
  service?: string;
  totalCaptured: number;
  summaryByEndpoint: EndpointSummary[];
  recentLogs: TunnelLogItem[];
}

export default function AdminTunnelLogsTab() {
  const [data, setData] = useState<TunnelLogResponse | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [clearing, setClearing] = useState<boolean>(false);
  const [copied, setCopied] = useState<boolean>(false);
  const [selectedEndpoint, setSelectedEndpoint] = useState<string>("");
  const [errorMsg, setErrorMsg] = useState<string>("");

  const fetchLogs = useCallback(async () => {
    setLoading(true);
    setErrorMsg("");
    try {
      const res = await apiFetch("/api/debug/tunnel-log?limit=100");
      const json = await res.json();
      if (json?.success) {
        setData(json);
      } else {
        setErrorMsg(json?.error || "터널 진단 로그를 불러오지 못했습니다.");
      }
    } catch (err: any) {
      setErrorMsg(err?.message || "네트워크 오류가 발생했습니다.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchLogs();
  }, [fetchLogs]);

  const handleClear = async () => {
    if (!confirm("수집된 터널 끊김 진단 로그를 모두 초기화하시겠습니까?")) return;
    setClearing(true);
    try {
      await apiFetch("/api/debug/tunnel-log", { method: "DELETE" });
      setSelectedEndpoint("");
      await fetchLogs();
    } finally {
      setClearing(false);
    }
  };

  const handleCopyJson = async () => {
    if (!data) return;
    try {
      await navigator.clipboard.writeText(JSON.stringify(data, null, 2));
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {}
  };

  const summary = data?.summaryByEndpoint || [];
  const logs = data?.recentLogs || [];
  const filteredLogs = selectedEndpoint
    ? logs.filter((item) => `${item.method} ${String(item.path || "").split("?")[0]}` === selectedEndpoint)
    : logs;

  const maxElapsedMs = logs.reduce((acc, item) => Math.max(acc, Number(item.elapsedMs || 0)), 0);
  const retriedLogs = logs.filter((item) => item.retried);
  const retryRecovered = retriedLogs.filter((item) => item.retrySucceeded).length;
  const retryRate =
    retriedLogs.length > 0 ? Math.round((retryRecovered / retriedLogs.length) * 100) : null;

  return (
    <div className="space-y-5">
      {/* 상단 헤더 및 액션 바 */}
      <div className="flex flex-wrap items-center justify-between gap-3 bg-white p-4 rounded-2xl border border-slate-200 shadow-2xs">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-rose-50 text-rose-600 flex items-center justify-center shrink-0">
            <WifiOff className="w-5 h-5" />
          </div>
          <div>
            <h2 className="text-sm font-black text-slate-900">터널 끊김(tunnel_disconnect) 정밀 진단</h2>
            <p className="text-xs text-slate-500">
              브라우저에서 발생한 <code>tunnel_disconnect</code> 및 502~504 오류 요청·소요시간을 자동 수집합니다.
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={fetchLogs}
            disabled={loading}
            className="px-3 py-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />
            새로고침
          </button>
          <button
            type="button"
            onClick={handleCopyJson}
            disabled={!data}
            className="px-3 py-1.5 rounded-xl bg-white hover:bg-slate-50 border border-slate-200 text-slate-700 text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer"
          >
            {copied ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
            {copied ? "복사됨" : "리포트 복사"}
          </button>
          <button
            type="button"
            onClick={handleClear}
            disabled={clearing || logs.length === 0}
            className="px-3 py-1.5 rounded-xl bg-rose-50 hover:bg-rose-100 disabled:opacity-40 text-rose-700 border border-rose-200 text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer"
          >
            <Trash2 className="w-3.5 h-3.5" />
            초기화
          </button>
        </div>
      </div>

      {errorMsg && (
        <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-xs font-bold text-rose-700">
          ⚠️ {errorMsg}
        </div>
      )}

      {/* KPI 4카드 */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="bg-white rounded-2xl border border-slate-200 p-4 shadow-2xs">
          <div className="text-[11px] font-bold text-slate-500 flex items-center gap-1.5">
            <AlertTriangle className="w-3.5 h-3.5 text-rose-500" /> 누적 끊김 건수
          </div>
          <div className="text-2xl font-black text-slate-900 mt-1 font-mono">
            {(data?.totalCaptured || 0).toLocaleString()}건
          </div>
        </div>
        <div className="bg-white rounded-2xl border border-slate-200 p-4 shadow-2xs">
          <div className="text-[11px] font-bold text-slate-500 flex items-center gap-1.5">
            <Activity className="w-3.5 h-3.5 text-indigo-500" /> 최다 발생 API
          </div>
          <div className="text-xs font-black text-slate-900 mt-2 font-mono truncate" title={summary[0]?.endpoint || "-"}>
            {summary[0] ? `${summary[0].endpoint} (${summary[0].count}회)` : "감지된 오류 없음"}
          </div>
        </div>
        <div className="bg-white rounded-2xl border border-slate-200 p-4 shadow-2xs">
          <div className="text-[11px] font-bold text-slate-500 flex items-center gap-1.5">
            <Clock className="w-3.5 h-3.5 text-amber-500" /> 최대 지연 시간
          </div>
          <div
            className={`text-2xl font-black mt-1 font-mono ${
              maxElapsedMs >= 50000 ? "text-rose-600" : "text-slate-900"
            }`}
          >
            {maxElapsedMs > 0 ? `${(maxElapsedMs / 1000).toFixed(1)}초` : "-"}
          </div>
        </div>
        <div className="bg-white rounded-2xl border border-slate-200 p-4 shadow-2xs">
          <div className="text-[11px] font-bold text-slate-500 flex items-center gap-1.5">
            <ShieldCheck className="w-3.5 h-3.5 text-emerald-500" /> 자동 재시도 복구율
          </div>
          <div className="text-2xl font-black text-emerald-700 mt-1 font-mono">
            {retryRate !== null ? `${retryRate}%` : "-"}
          </div>
          {retriedLogs.length > 0 && (
            <div className="text-[10px] text-slate-400 mt-0.5">
              {retryRecovered} / {retriedLogs.length}건 자동 복구
            </div>
          )}
        </div>
      </div>

      {/* 엔드포인트별 집계 테이블 */}
      <div className="bg-white rounded-2xl border border-slate-200 overflow-hidden shadow-2xs">
        <div className="px-4 py-3 border-b border-slate-100 flex items-center justify-between">
          <h3 className="text-xs font-black text-slate-800">
            API 엔드포인트별 발생 집계 ({summary.length}개)
          </h3>
          {selectedEndpoint && (
            <button
              type="button"
              onClick={() => setSelectedEndpoint("")}
              className="text-[11px] font-bold text-indigo-600 inline-flex items-center gap-1 cursor-pointer"
            >
              필터 해제 ({selectedEndpoint}) <X className="w-3 h-3" />
            </button>
          )}
        </div>
        {summary.length === 0 ? (
          <div className="p-8 text-center text-xs text-slate-400">
            현재 수집된 터널 끊김 오류가 없습니다. (정상 운영 중)
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-50 text-slate-500 border-b border-slate-200">
                <tr>
                  <th className="px-4 py-2.5 font-bold">요청 API (클릭 시 필터)</th>
                  <th className="px-3 py-2.5 font-bold text-right">발생 횟수</th>
                  <th className="px-3 py-2.5 font-bold text-right">평균 지연</th>
                  <th className="px-3 py-2.5 font-bold text-right">최대 지연</th>
                  <th className="px-3 py-2.5 font-bold">최근 오류</th>
                  <th className="px-4 py-2.5 font-bold text-right">마지막 발생</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {summary.map((s) => {
                  const isSelected = selectedEndpoint === s.endpoint;
                  return (
                    <tr
                      key={s.endpoint}
                      onClick={() => setSelectedEndpoint(isSelected ? "" : s.endpoint)}
                      className={`cursor-pointer transition ${
                        isSelected ? "bg-indigo-50" : "hover:bg-slate-50"
                      }`}
                    >
                      <td className="px-4 py-2.5 font-mono font-bold text-slate-900">{s.endpoint}</td>
                      <td className="px-3 py-2.5 text-right font-mono font-black text-rose-600">{s.count}회</td>
                      <td className="px-3 py-2.5 text-right font-mono text-slate-700">
                        {(s.avgElapsedMs / 1000).toFixed(2)}s
                      </td>
                      <td
                        className={`px-3 py-2.5 text-right font-mono font-bold ${
                          s.maxElapsedMs >= 50000 ? "text-rose-600" : "text-slate-700"
                        }`}
                      >
                        {(s.maxElapsedMs / 1000).toFixed(2)}s
                      </td>
                      <td className="px-3 py-2.5">
                        <span className="px-2 py-0.5 rounded-full bg-rose-50 text-rose-700 font-mono text-[10px] font-bold">
                          {s.lastError}
                        </span>
                      </td>
                      <td className="px-4 py-2.5 text-right font-mono text-slate-500 text-[11px]">{s.lastAt}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* 최근 상세 로그 */}
      <div className="bg-white rounded-2xl border border-slate-200 overflow-hidden shadow-2xs">
        <div className="px-4 py-3 border-b border-slate-100 flex items-center justify-between">
          <h3 className="text-xs font-black text-slate-800">
            최근 발생 상세 로그 ({filteredLogs.length}건)
          </h3>
        </div>
        {filteredLogs.length === 0 ? (
          <div className="p-8 text-center text-xs text-slate-400">표시할 상세 로그가 없습니다.</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-50 text-slate-500 border-b border-slate-200">
                <tr>
                  <th className="px-3 py-2 font-bold">발생 시각</th>
                  <th className="px-3 py-2 font-bold">화면 경로</th>
                  <th className="px-3 py-2 font-bold">요청 API</th>
                  <th className="px-3 py-2 font-bold">오류</th>
                  <th className="px-3 py-2 font-bold text-right">지연</th>
                  <th className="px-3 py-2 font-bold text-center">재시도</th>
                  <th className="px-3 py-2 font-bold">request_id</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filteredLogs.map((item) => (
                  <tr key={item.id} className="hover:bg-slate-50">
                    <td className="px-3 py-2 font-mono text-[11px] text-slate-500 whitespace-nowrap">{item.at}</td>
                    <td className="px-3 py-2 font-mono text-[11px] text-slate-600">{item.pagePath || "-"}</td>
                    <td className="px-3 py-2 font-mono text-[11px] font-bold text-slate-900 max-w-[280px] truncate" title={`${item.method} ${item.path}`}>
                      <span className="text-indigo-600 mr-1">{item.method}</span>
                      {item.path}
                    </td>
                    <td className="px-3 py-2">
                      <span className="px-1.5 py-0.5 rounded bg-rose-50 text-rose-700 font-mono text-[10px] font-bold">
                        {item.error} ({item.status})
                      </span>
                    </td>
                    <td className="px-3 py-2 text-right font-mono text-[11px] text-slate-700 whitespace-nowrap">
                      {(item.elapsedMs / 1000).toFixed(2)}s
                    </td>
                    <td className="px-3 py-2 text-center">
                      {!item.retried ? (
                        <span className="text-[10px] text-slate-400">-</span>
                      ) : item.retrySucceeded ? (
                        <span className="px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800 text-[10px] font-bold">
                          복구됨
                        </span>
                      ) : (
                        <span className="px-1.5 py-0.5 rounded bg-rose-100 text-rose-800 text-[10px] font-bold">
                          실패
                        </span>
                      )}
                    </td>
                    <td className="px-3 py-2 font-mono text-[10px] text-slate-400 max-w-[140px] truncate" title={item.requestId || ""}>
                      {item.requestId || "-"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
