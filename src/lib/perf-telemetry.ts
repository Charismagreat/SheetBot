import fs from 'fs';
import os from 'os';
import path from 'path';

/**
 * 시트봇(SheetBot) 서버 부하·처리 효율 경량 계측(Telemetry) 모듈
 * - 배포 디렉토리 외부(~/.egdesk/perf-logs/sheetbot-YYYY-MM-DD.jsonl)에 영구 JSONL 기록
 */

export type PerfServiceName = 'filetosheet' | 'sheetbot';

export interface PerfLogEntry {
  ts: string;
  tsMs: number;
  service: PerfServiceName;
  operation: string;
  mode?: string;
  status?: number | string;
  ok: boolean;
  durationMs: number;
  cpuUserMs: number;
  cpuSystemMs: number;
  rssMb: number;
  heapUsedMb: number;
  heapDeltaMb: number;
  inFlight: number;
  fileBytes?: number;
  deduplicated?: boolean;
  meta?: Record<string, any>;
}

const SERVICE_NAME: PerfServiceName = 'sheetbot';
let activeInFlight = 0;
let lastPruneDateKey = '';

function resolveSharedEgdeskRoot(): string {
  const home = os.homedir();
  // EGDesk 배포 런처가 homedir을 .../.egdesk/deployments/<App>/<ver> 로 오버라이드한 경우 상위 .egdesk 로 정규화
  const m = home.match(/^(.*[\\/]\.egdesk)[\\/]deployments[\\/]/i);
  if (m && m[1]) {
    return m[1];
  }
  return path.join(home, '.egdesk');
}

export function getPerfLogDir(): string {
  const dir =
    process.env.EGDESK_PERF_LOG_DIR?.trim() ||
    path.join(resolveSharedEgdeskRoot(), 'perf-logs');
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

function pruneOldPerfLogs(retentionDays = 14): void {
  try {
    const todayKey = getKstDateKey();
    if (lastPruneDateKey === todayKey) return;
    lastPruneDateKey = todayKey;

    const dir = getPerfLogDir();
    const cutoffMs = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
    for (const file of fs.readdirSync(dir)) {
      if (!file.endsWith('.jsonl')) continue;
      const fullPath = path.join(dir, file);
      try {
        const stat = fs.statSync(fullPath);
        if (stat.mtimeMs < cutoffMs) fs.unlinkSync(fullPath);
      } catch {}
    }
  } catch {}
}

function getKstDateKey(date = new Date()): string {
  const kst = new Date(date.getTime() + 9 * 60 * 60 * 1000);
  return kst.toISOString().slice(0, 10);
}

function getKstTimestamp(date = new Date()): string {
  const kst = new Date(date.getTime() + 9 * 60 * 60 * 1000);
  return kst.toISOString().replace('T', ' ').slice(0, 23);
}

function appendPerfEntry(entry: PerfLogEntry): void {
  try {
    pruneOldPerfLogs(14);
    const dir = getPerfLogDir();
    const filePath = path.join(dir, `${entry.service}-${getKstDateKey()}.jsonl`);
    const line = JSON.stringify(entry) + '\n';
    void fs.promises.appendFile(filePath, line, 'utf8').catch(() => {});
  } catch {}
}

export interface PerfSpan {
  end: (result?: {
    ok?: boolean;
    status?: number | string;
    mode?: string;
    fileBytes?: number;
    deduplicated?: boolean;
    meta?: Record<string, any>;
  }) => PerfLogEntry;
}

export function startPerfSpan(
  operation: string,
  initialMeta?: Record<string, any>
): PerfSpan {
  const startHr = process.hrtime.bigint();
  const startCpu = process.cpuUsage();
  const startMem = process.memoryUsage();
  activeInFlight++;
  const peakInFlight = activeInFlight;
  let ended = false;

  return {
    end(result = {}) {
      if (!ended) {
        ended = true;
        activeInFlight = Math.max(0, activeInFlight - 1);
      }
      const durationMs = Number(process.hrtime.bigint() - startHr) / 1_000_000;
      const cpuDelta = process.cpuUsage(startCpu);
      const endMem = process.memoryUsage();

      const entry: PerfLogEntry = {
        ts: getKstTimestamp(),
        tsMs: Date.now(),
        service: SERVICE_NAME,
        operation,
        mode: result.mode,
        status: result.status ?? (result.ok === false ? 500 : 200),
        ok: result.ok !== false,
        durationMs: Math.round(durationMs * 10) / 10,
        cpuUserMs: Math.round((cpuDelta.user / 1000) * 10) / 10,
        cpuSystemMs: Math.round((cpuDelta.system / 1000) * 10) / 10,
        rssMb: Math.round((endMem.rss / (1024 * 1024)) * 10) / 10,
        heapUsedMb: Math.round((endMem.heapUsed / (1024 * 1024)) * 10) / 10,
        heapDeltaMb:
          Math.round(((endMem.heapUsed - startMem.heapUsed) / (1024 * 1024)) * 100) / 100,
        inFlight: peakInFlight,
        ...(result.fileBytes !== undefined ? { fileBytes: result.fileBytes } : {}),
        ...(result.deduplicated ? { deduplicated: true } : {}),
        ...(initialMeta || result.meta
          ? { meta: { ...(initialMeta || {}), ...(result.meta || {}) } }
          : {}),
      };
      appendPerfEntry(entry);
      return entry;
    },
  };
}

export function recordPerfEvent(
  operation: string,
  payload: {
    mode?: string;
    ok?: boolean;
    durationMs?: number;
    fileBytes?: number;
    deduplicated?: boolean;
    meta?: Record<string, any>;
  } = {}
): void {
  const mem = process.memoryUsage();
  appendPerfEntry({
    ts: getKstTimestamp(),
    tsMs: Date.now(),
    service: SERVICE_NAME,
    operation,
    mode: payload.mode,
    ok: payload.ok !== false,
    durationMs: Math.round((payload.durationMs ?? 0) * 10) / 10,
    cpuUserMs: 0,
    cpuSystemMs: 0,
    rssMb: Math.round((mem.rss / (1024 * 1024)) * 10) / 10,
    heapUsedMb: Math.round((mem.heapUsed / (1024 * 1024)) * 10) / 10,
    heapDeltaMb: 0,
    inFlight: activeInFlight,
    ...(payload.fileBytes !== undefined ? { fileBytes: payload.fileBytes } : {}),
    ...(payload.deduplicated ? { deduplicated: true } : {}),
    ...(payload.meta ? { meta: payload.meta } : {}),
  });
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx] * 10) / 10;
}

export function summarizePerfLogs(days = 7, serviceFilter: PerfServiceName | 'all' = SERVICE_NAME) {
  const dir = getPerfLogDir();
  const entries: PerfLogEntry[] = [];
  const cutoffMs = Date.now() - days * 24 * 60 * 60 * 1000;

  if (fs.existsSync(dir)) {
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl'));
    for (const file of files) {
      if (serviceFilter !== 'all' && !file.startsWith(`${serviceFilter}-`)) continue;
      try {
        const lines = fs.readFileSync(path.join(dir, file), 'utf8').split(/\r?\n/);
        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            const obj = JSON.parse(line) as PerfLogEntry;
            if ((obj.tsMs || 0) >= cutoffMs) {
              entries.push(obj);
            }
          } catch {}
        }
      } catch {}
    }
  }

  const byOperation: Record<string, PerfLogEntry[]> = {};
  let totalBytes = 0;
  let deduplicatedCount = 0;
  let linkOnlyCount = 0;
  let maxRssMb = 0;
  let maxHeapMb = 0;
  let maxInFlight = 0;

  for (const e of entries) {
    if (!byOperation[e.operation]) byOperation[e.operation] = [];
    byOperation[e.operation].push(e);
    if (e.fileBytes) totalBytes += e.fileBytes;
    if (e.deduplicated) deduplicatedCount++;
    if (e.mode === 'link_only') linkOnlyCount++;
    if (e.rssMb > maxRssMb) maxRssMb = e.rssMb;
    if (e.heapUsedMb > maxHeapMb) maxHeapMb = e.heapUsedMb;
    if (e.inFlight > maxInFlight) maxInFlight = e.inFlight;
  }

  const operationStats = Object.entries(byOperation).map(([op, list]) => {
    const durations = list.map((x) => x.durationMs).sort((a, b) => a - b);
    const cpus = list.map((x) => x.cpuUserMs + x.cpuSystemMs);
    const okCount = list.filter((x) => x.ok).length;
    const dedup = list.filter((x) => x.deduplicated).length;
    const bytes = list.reduce((s, x) => s + (x.fileBytes || 0), 0);
    return {
      operation: op,
      count: list.length,
      successRate: Math.round((okCount / list.length) * 1000) / 10,
      deduplicatedCount: dedup,
      totalMb: Math.round((bytes / (1024 * 1024)) * 100) / 100,
      avgMs: Math.round((durations.reduce((a, b) => a + b, 0) / durations.length) * 10) / 10,
      p50Ms: percentile(durations, 50),
      p95Ms: percentile(durations, 95),
      p99Ms: percentile(durations, 99),
      maxMs: durations[durations.length - 1] || 0,
      avgCpuMs: Math.round((cpus.reduce((a, b) => a + b, 0) / cpus.length) * 10) / 10,
    };
  });

  const memNow = process.memoryUsage();
  return {
    service: serviceFilter,
    logDir: dir,
    days,
    totalEvents: entries.length,
    totalTransferredMb: Math.round((totalBytes / (1024 * 1024)) * 100) / 100,
    deduplicatedCount,
    linkOnlyCount,
    peakRssMb: maxRssMb,
    peakHeapUsedMb: maxHeapMb,
    peakInFlight: maxInFlight,
    currentProcess: {
      rssMb: Math.round((memNow.rss / (1024 * 1024)) * 10) / 10,
      heapUsedMb: Math.round((memNow.heapUsed / (1024 * 1024)) * 10) / 10,
      inFlight: activeInFlight,
      uptimeSec: Math.round(process.uptime()),
    },
    operations: operationStats.sort((a, b) => b.count - a.count),
    recentSlowest: [...entries]
      .sort((a, b) => b.durationMs - a.durationMs)
      .slice(0, 10)
      .map((e) => ({
        ts: e.ts,
        operation: e.operation,
        mode: e.mode,
        durationMs: e.durationMs,
        cpuMs: Math.round((e.cpuUserMs + e.cpuSystemMs) * 10) / 10,
        heapDeltaMb: e.heapDeltaMb,
        fileKb: e.fileBytes ? Math.round(e.fileBytes / 1024) : 0,
      })),
  };
}
