export const dynamic = "force-dynamic";

import { NextResponse } from "next/server";
import { getCurrentUserEmail, isCurrentUserAdmin } from "@/lib/auth";
import { queryTable } from "@/lib/egdesk-helpers";

/**
 * GET /api/admin/easybot-events
 * EasyBot 관리자 실시간 이벤트 감시용 엔드포인트
 * (브라우저의 /__user_data_proxy 직접 호출을 대체하며 관리자 세션을 검증합니다.)
 */
export async function GET() {
  try {
    const adminEmail = await getCurrentUserEmail();
    if (!adminEmail || !(await isCurrentUserAdmin(adminEmail))) {
      return NextResponse.json(
        { success: false, error: "관리자 권한이 필요합니다." },
        { status: 403 }
      );
    }

    const [entRes, taxRes, genRes, devRes] = await Promise.all([
      queryTable("sheetbot_enterprise_inquiries", {
        orderBy: "id",
        orderDirection: "DESC",
        limit: 10,
      }).catch(() => ({ rows: [] })),
      queryTable("sheetbot_tax_invoices", {
        orderBy: "id",
        orderDirection: "DESC",
        limit: 10,
      }).catch(() => ({ rows: [] })),
      queryTable("sheetbot_inquiries", {
        orderBy: "id",
        orderDirection: "DESC",
        limit: 20,
      }).catch(() => ({ rows: [] })),
      queryTable("sheetbot_user_devices", {
        limit: 10,
      }).catch(() => ({ rows: [] })),
    ]);

    return NextResponse.json(
      {
        success: true,
        enterpriseInquiries: (entRes.rows || []).filter((r: any) => !r.deleted_at),
        taxInvoices: (taxRes.rows || []).filter((r: any) => !r.deleted_at),
        inquiries: (genRes.rows || []).filter((r: any) => !r.deleted_at),
        devices: (devRes.rows || []).filter((r: any) => !r.deleted_at),
      },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (err: any) {
    console.error("[GET /api/admin/easybot-events] Error:", err);
    return NextResponse.json(
      { success: false, error: err?.message || "관리자 이벤트 조회 실패" },
      { status: 500 }
    );
  }
}
