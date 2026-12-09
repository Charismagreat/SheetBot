import { NextRequest, NextResponse } from 'next/server';
import { getCurrentUserEmail, isCurrentUserAdmin } from '@/lib/auth';
import { summarizePerfLogs } from '@/lib/perf-telemetry';

/**
 * GET /api/admin/perf-metrics?days=7&service=all
 * 시트봇(또는 파투 포함 통합 all) 서버 부하·처리 효율 JSONL 로그 집계 리포트 반환
 */
export async function GET(request: NextRequest) {
  try {
    // 개발 환경 외에는 관리자 인증 필수
    if (process.env.NODE_ENV !== 'development') {
      const headerEmail =
        request.headers.get('x-sheetbot-user-email') || request.headers.get('x-user-email');
      const email =
        (headerEmail || (await getCurrentUserEmail(request).catch(() => null)))?.toLowerCase().trim() ||
        null;
      const isAdmin = email ? await isCurrentUserAdmin(email).catch(() => false) : false;
      if (!isAdmin) {
        return NextResponse.json(
          { success: false, error: '관리자 권한이 필요합니다.' },
          { status: 403 }
        );
      }
    }

    const { searchParams } = new URL(request.url);
    const days = Math.max(1, Math.min(30, Number(searchParams.get('days') || 7) || 7));
    const serviceParam = searchParams.get('service');
    const service =
      serviceParam === 'all' || serviceParam === 'sheetbot' || serviceParam === 'filetosheet'
        ? serviceParam
        : 'all';
    const summary = summarizePerfLogs(days, service);
    return NextResponse.json({ success: true, ...summary });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err?.message || '성능 리포트 집계 실패' },
      { status: 500 }
    );
  }
}
