export const dynamic = "force-dynamic";

import { NextResponse } from "next/server";
import { getOrCreateUserWallet } from "@/lib/token-wallet";
import { queryTable } from "@/lib/egdesk-helpers";

export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const userEmail = searchParams.get("userEmail");
    const includeHistory = searchParams.get("includeHistory") === "1";

    if (!userEmail) {
      return NextResponse.json(
        { success: false, error: "userEmail 파라미터가 필요합니다." },
        { status: 400 }
      );
    }

    const cleanEmail = userEmail.toLowerCase().trim();
    const wallet = await getOrCreateUserWallet(cleanEmail);

    let history: Array<{
      id: string;
      title: string;
      amountKrw: number;
      tokens: number;
      status: string;
      paymentMethod: string;
      createdAt: string;
    }> = [];

    if (includeHistory) {
      const [ordersRes, depositsRes] = await Promise.all([
        queryTable("sheetbot_payment_orders", {
          filters: { user_email: cleanEmail },
          orderBy: "id",
          orderDirection: "DESC",
          limit: 20,
        }).catch(() => ({ rows: [] })),
        queryTable("sheetbot_deposit_requests", {
          filters: { user_email: cleanEmail },
          orderBy: "id",
          orderDirection: "DESC",
          limit: 20,
        }).catch(() => ({ rows: [] })),
      ]);

      const orderItems = (ordersRes.rows || [])
        .filter((r: any) => !r.deleted_at)
        .map((r: any) => ({
          id: `ord_${r.order_id || r.id}`,
          title: String(r.package_name || "시트봇 토큰 충전"),
          amountKrw: Number(r.amount_krw || 0),
          tokens: Number(r.tokens_credited || 0),
          status: "COMPLETED",
          paymentMethod: String(r.payment_method || "결제 완료"),
          createdAt: String(r.created_at || ""),
        }));

      // PENDING 또는 CANCELLED 무통장 신청 건만 추가 (COMPLETED는 orders에 중복 존재할 수 있으므로 PENDING/CANCELLED 우선 표시)
      const depositItems = (depositsRes.rows || [])
        .filter((r: any) => !r.deleted_at && String(r.status || "").toUpperCase() !== "COMPLETED")
        .map((r: any) => ({
          id: `dep_${r.id}`,
          title: String(r.package_name || "무통장 입금 신청"),
          amountKrw: Number(r.amount_krw || 0),
          tokens: Number(r.tokens_to_credit || 0),
          status: String(r.status || "PENDING").toUpperCase(),
          paymentMethod: `무통장 (${r.bank_name || "입금대기"} · ${r.depositor_name || ""})`,
          createdAt: String(r.created_at || ""),
        }));

      history = [...depositItems, ...orderItems]
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(0, 30);
    }

    return NextResponse.json(
      {
        success: true,
        userEmail: wallet.userEmail,
        balanceTokens: wallet.balanceTokens,
        totalPurchasedTokens: wallet.totalPurchasedTokens,
        totalUsedTokens: wallet.totalUsedTokens,
        tier: wallet.tier,
        ...(includeHistory ? { history } : {}),
      },
      {
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
        },
      }
    );
  } catch (err: any) {
    console.error("[Balance-API] GET error:", err);
    return NextResponse.json({ success: false, error: err.message }, { status: 500 });
  }
}

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Requested-With",
    },
  });
}
