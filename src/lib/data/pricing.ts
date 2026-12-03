export interface UserWallet {
  balanceTokens: number;
  totalPurchasedTokens: number;
  totalUsedTokens: number;
  tier: string;
}

export interface PaymentPackage {
  id: string;
  name: string;
  priceKrw: number;
  tokens: number;
  bonusTokens: number;
  totalTokens: number;
  tag?: string;
  isPopular?: boolean;
}

export interface PaymentOrder {
  id: string;
  order_id: string;
  package_name: string;
  amount_krw: number;
  tokens_credited: number;
  payment_method: string;
  created_at: string;
}

export const DEFAULT_PACKAGES: PaymentPackage[] = [
  {
    id: "pkg_starter",
    name: "Starter (체험형)",
    priceKrw: 5000,
    tokens: 500000,
    bonusTokens: 0,
    totalTokens: 500000,
    tag: "약 250회 AI 처리 가능",
  },
  {
    id: "pkg_standard",
    name: "Standard (인기 추천)",
    priceKrw: 12000,
    tokens: 1200000,
    bonusTokens: 300000,
    totalTokens: 1500000,
    tag: "+25% 보너스 토큰",
    isPopular: true,
  },
  {
    id: "pkg_pro",
    name: "Pro Automation",
    priceKrw: 30000,
    tokens: 3000000,
    bonusTokens: 1500000,
    totalTokens: 4500000,
    tag: "+50% 대용량 보너스",
  },
];
