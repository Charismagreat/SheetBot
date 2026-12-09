#!/usr/bin/env node
/**
 * 파투(FileToSheet) + 시트봇(SheetBot) 서버 부하·처리 효율 통합 분석 CLI
 * 사용법: node scripts/analyze-perf-logs.mjs [--days 7] [--service all|filetosheet|sheetbot]
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

const args = process.argv.slice(2);
const getArg = (flag, def) => {
  const i = args.indexOf(flag);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
};

const days = Math.max(1, Number(getArg('--days', '7')) || 7);
const serviceFilter = getArg('--service', 'all');
const logDir =
  process.env.EGDESK_PERF_LOG_DIR?.trim() ||
  path.join(os.homedir(), '.egdesk', 'perf-logs');

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx] * 10) / 10;
}

if (!fs.existsSync(logDir)) {
  console.log(`로그 디렉토리가 아직 없습니다: ${logDir}`);
  process.exit(0);
}

const cutoffMs = Date.now() - days * 24 * 60 * 60 * 1000;
const entries = [];
for (const file of fs.readdirSync(logDir).filter((f) => f.endsWith('.jsonl'))) {
  if (serviceFilter !== 'all' && !file.startsWith(`${serviceFilter}-`)) continue;
  for (const line of fs.readFileSync(path.join(logDir, file), 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line);
      if ((obj.tsMs || 0) >= cutoffMs) entries.push(obj);
    } catch {}
  }
}

console.log(`\n=============================================================`);
console.log(` 📊 EGDesk 파투·시트봇 서버 부하 & 처리 효율 리포트 (최근 ${days}일)`);
console.log(` 📁 로그 경로: ${logDir}`);
console.log(` 🔎 대상 서비스: ${serviceFilter} | 총 이벤트: ${entries.length}건`);
console.log(`=============================================================\n`);

if (entries.length === 0) {
  console.log('수집된 성능 로그가 없습니다.');
  process.exit(0);
}

const totalBytes = entries.reduce((s, e) => s + (e.fileBytes || 0), 0);
const dedupCount = entries.filter((e) => e.deduplicated).length;
const linkOnlyCount = entries.filter((e) => e.mode === 'link_only').length;
const peakRss = Math.max(...entries.map((e) => e.rssMb || 0));
const peakHeap = Math.max(...entries.map((e) => e.heapUsedMb || 0));
const peakInFlight = Math.max(...entries.map((e) => e.inFlight || 0));

console.log(`[핵심 요약]`);
console.log(` • 총 처리 파일 용량 : ${(totalBytes / (1024 * 1024)).toFixed(2)} MB`);
console.log(` • 중복 차단(멱등성) : ${dedupCount}건 (재전송 폭주 방지)`);
console.log(` • link_only 절감    : ${linkOnlyCount}건 (구글 드라이브 중복 업로드 회피)`);
console.log(` • 피크 RSS / Heap   : ${peakRss} MB / ${peakHeap} MB`);
console.log(` • 피크 동시 요청수  : ${peakInFlight}건\n`);

const grouped = {};
for (const e of entries) {
  const key = `${e.service}:${e.operation}`;
  if (!grouped[key]) grouped[key] = [];
  grouped[key].push(e);
}

const table = Object.entries(grouped).map(([key, list]) => {
  const durs = list.map((x) => x.durationMs || 0).sort((a, b) => a - b);
  const cpus = list.map((x) => (x.cpuUserMs || 0) + (x.cpuSystemMs || 0));
  const ok = list.filter((x) => x.ok !== false).length;
  const bytes = list.reduce((s, x) => s + (x.fileBytes || 0), 0);
  return {
    작업: key,
    건수: list.length,
    성공률: `${((ok / list.length) * 100).toFixed(1)}%`,
    중복차단: list.filter((x) => x.deduplicated).length,
    용량MB: Number((bytes / (1024 * 1024)).toFixed(2)),
    p50ms: percentile(durs, 50),
    p95ms: percentile(durs, 95),
    maxMs: durs[durs.length - 1] || 0,
    평균CPUms: Number((cpus.reduce((a, b) => a + b, 0) / cpus.length).toFixed(1)),
  };
});

console.log(`[작업별 성능 및 부하 통계]`);
console.table(table);

const slowest = [...entries]
  .sort((a, b) => (b.durationMs || 0) - (a.durationMs || 0))
  .slice(0, 5)
  .map((e) => ({
    시각: e.ts,
    서비스: e.service,
    작업: e.operation,
    모드: e.mode || '-',
    소요ms: e.durationMs,
    CPUms: Number(((e.cpuUserMs || 0) + (e.cpuSystemMs || 0)).toFixed(1)),
    Heap증감MB: e.heapDeltaMb,
    크기KB: e.fileBytes ? Math.round(e.fileBytes / 1024) : 0,
  }));

console.log(`\n[느린 요청 TOP 5]`);
console.table(slowest);
