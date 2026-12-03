export const dynamic = "force-dynamic";

import { NextResponse } from "next/server";
import { migrateSheetBotWalletsScale10xIfNeeded } from "@/lib/token-wallet";

/**
 * GET /api/admin/wallet-scale-migration
 * 시트봇 토큰 1T = 0.01원 표준화 10배 마이그레이션 상태 확인 (Dry-run)
 */
export async function GET() {
  try {
    const result = await migrateSheetBotWalletsScale10xIfNeeded({ dryRun: true });
    return NextResponse.json({ success: true, ...result });
  } catch (error: any) {
    return NextResponse.json(
      { success: false, error: error?.message || "마이그레이션 상태 조회 실패" },
      { status: 500 }
    );
  }
}

/**
 * POST /api/admin/wallet-scale-migration
 * 시트봇 토큰 1T = 0.01원 표준화 10배 마이그레이션 수동 실행 (1회성 멱등 보장)
 */
export async function POST(request: Request) {
  try {
    const body = await request.json().catch(() => ({}));
    const dryRun = Boolean(body?.dryRun);
    const result = await migrateSheetBotWalletsScale10xIfNeeded({ dryRun });
    return NextResponse.json({ success: true, ...result });
  } catch (error: any) {
    return NextResponse.json(
      { success: false, error: error?.message || "마이그레이션 실행 실패" },
      { status: 500 }
    );
  }
}
