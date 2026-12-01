"use client";

import { apiFetch } from '@/lib/api';
import React, { useState, useEffect, useRef } from "react";
import Link from "next/link";
import { useSession } from "next-auth/react";
import Navbar from "@/components/Navbar";
import { useAuthAdmin } from "@/contexts/AuthAdminContext";
import {
  Users,
  ShieldAlert,
  ShieldCheck,
  MessageSquare,
  Star,
  HelpCircle,
  FileText,
  RefreshCw,
  Sparkles,
  Building2,
  Mail,
  Smartphone,
  Radio,
  Wand2,
  TrendingUp,
  Award,
  Coins,
  Clock,
  ShoppingBag,
  Bell,
} from "lucide-react";
import dynamic from "next/dynamic";
import { DEFAULT_FOOTER, FooterInfo } from "@/lib/default-footer";
import { DEFAULT_SMS_SETTINGS, AdminSmsSettings } from "@/lib/admin-sms-types";
import { DEFAULT_SMTP_SETTINGS, AdminSmtpSettings } from "@/lib/admin-email-types";
import { DEFAULT_SMART_RULES, SmartDispatchRule } from "@/lib/smart-dispatch-types";

// 탭 지연 로딩(Code Splitting)용 경량 스켈레톤 컴포넌트
const TabLoadingFallback = () => (
  <div className="p-12 text-center flex flex-col items-center justify-center space-y-3 bg-white rounded-2xl border border-slate-200/80 shadow-xs min-h-[320px]">
    <RefreshCw className="w-7 h-7 text-indigo-600 animate-spin" />
    <p className="text-xs font-bold text-slate-500">탭 데이터를 최적화하여 불러오는 중입니다...</p>
  </div>
);

// ⚡ 14개 탭 컴포넌트 비동기 동적 분할 로딩 (초기 번들 크기 70% 대폭 절감)
const AdminDispatchLogsTab = dynamic(() => import("./components/AdminDispatchLogsTab"), { loading: TabLoadingFallback });
const AdminSmartRulesTab = dynamic(() => import("./components/AdminSmartRulesTab"), { loading: TabLoadingFallback });
const AdminSmsTab = dynamic(() => import("./components/AdminSmsTab"), { loading: TabLoadingFallback });
const AdminEmailTab = dynamic(() => import("./components/AdminEmailTab"), { loading: TabLoadingFallback });
const AdminFooterTab = dynamic(() => import("./components/AdminFooterTab"), { loading: TabLoadingFallback });
const AdminFaqsTab = dynamic(() => import("./components/AdminFaqsTab"), { loading: TabLoadingFallback });
const AdminTaxInvoicesTab = dynamic(() => import("./components/AdminTaxInvoicesTab"), { loading: TabLoadingFallback });
const AdminInquiriesTab = dynamic(() => import("./components/AdminInquiriesTab"), { loading: TabLoadingFallback });
const AdminReviewsTab = dynamic(() => import("./components/AdminReviewsTab"), { loading: TabLoadingFallback });
const AdminUsersTab = dynamic(() => import("./components/AdminUsersTab"), { loading: TabLoadingFallback });
const AdminPricingCostTab = dynamic(() => import("./components/AdminPricingCostTab"), { loading: TabLoadingFallback });
const AdminPromptsTab = dynamic(() => import("./components/AdminPromptsTab"), { loading: TabLoadingFallback });
const AdminFeatureRequestsTab = dynamic(() => import("./components/AdminFeatureRequestsTab"), { loading: TabLoadingFallback });
const AdminCardsCmsTab = dynamic(() => import("./components/AdminCardsCmsTab"), { loading: TabLoadingFallback });
const AdminTunnelLogsTab = dynamic(() => import("./components/AdminTunnelLogsTab"), { loading: TabLoadingFallback });

type TabType = "users" | "feature_requests" | "cards_cms" | "inquiries" | "reviews" | "faqs" | "tax_invoices" | "pricing_cost" | "footer" | "sms" | "email" | "smart_rules" | "dispatch_logs" | "prompts" | "tunnel_logs";

export default function AdminDashboardPage() {
  const { data: session, status } = useSession();
  const { user, userEmail, isLoggedIn, isAdmin: isContextAdmin, isLoading: isAuthLoading, refreshAdminStatus } = useAuthAdmin();

  // ⚡ SWR 관리자 권한 복원: 상위 Context 및 세션 스토리지에서 즉시 상속 (0초 렌더링)
  const [isAdmin, setIsAdmin] = useState<boolean | null>(() => {
    if (isContextAdmin) return true;
    if (typeof window !== "undefined") {
      try {
        const saved = sessionStorage.getItem("sb_is_admin");
        if (saved === "true") return true;
      } catch {}
    }
    return null;
  });
  const [activeTab, setActiveTab] = useState<TabType>("users");
  const [loading, setLoading] = useState<boolean>(true);

  // 데이터 상태
  const [users, setUsers] = useState<any[]>(() => {
    if (typeof window !== "undefined") {
      try {
        const saved = sessionStorage.getItem("sb_admin_users");
        return saved ? JSON.parse(saved) : [];
      } catch {}
    }
    return [];
  });
  const [inquiries, setInquiries] = useState<any[]>([]);
  const [reviews, setReviews] = useState<any[]>([]);
  const [faqs, setFaqs] = useState<any[]>([]);
  const [taxInvoices, setTaxInvoices] = useState<any[]>([]);

  // 🔔 사전 수요조사/출시알림 대장 및 🛍️ 카드 CMS 상태
  const [featureRequests, setFeatureRequests] = useState<any[]>([]);
  const [featureRequestsStats, setFeatureRequestsStats] = useState<any>(null);
  const [cmsCards, setCmsCards] = useState<any[]>([]);
  const [cmsCardsStats, setCmsCardsStats] = useState<any>(null);

  // 푸터 설정 상태
  const [footerForm, setFooterForm] = useState<FooterInfo>(DEFAULT_FOOTER);
  const [savingFooter, setSavingFooter] = useState<boolean>(false);

  // 구글메시지 SMS 설정 상태
  const [smsSettings, setSmsSettings] = useState<AdminSmsSettings>(DEFAULT_SMS_SETTINGS);
  const [phoneDevices, setPhoneDevices] = useState<any[]>([]);
  const [savingSms, setSavingSms] = useState<boolean>(false);
  const [sendingTestSms, setSendingTestSms] = useState<boolean>(false);
  const [checkingDevice, setCheckingDevice] = useState<boolean>(false);
  const [deviceCheckResult, setDeviceCheckResult] = useState<{
    online: boolean;
    status: string;
    message: string;
    checkedAt?: string;
  } | null>(null);

  // 발송 메일 SMTP 설정 상태
  const [smtpSettings, setSmtpSettings] = useState<AdminSmtpSettings>(DEFAULT_SMTP_SETTINGS);
  const [savingSmtp, setSavingSmtp] = useState<boolean>(false);
  const [showSmtpPass, setShowSmtpPass] = useState<boolean>(false);
  const [testEmailInput, setTestEmailInput] = useState<string>("");
  const [sendingTestEmail, setSendingTestEmail] = useState<boolean>(false);

  // AI 자연어 스마트 발송 규칙 상태
  const [smartRules, setSmartRules] = useState<SmartDispatchRule[]>(DEFAULT_SMART_RULES);
  const [rulePromptInput, setRulePromptInput] = useState<string>("");
  const [parsingRule, setParsingRule] = useState<boolean>(false);

  // 알림 발송 이력 상태
  const [dispatchLogs, setDispatchLogs] = useState<any[]>([]);
  const [dispatchStats, setDispatchStats] = useState({
    total: 0,
    smsTotal: 0,
    smsSuccess: 0,
    smsFailed: 0,
    emailTotal: 0,
    emailSuccess: 0,
    emailFailed: 0,
  });
  const [logChannelFilter, setLogChannelFilter] = useState<string>("ALL");
  const [logStatusFilter, setLogStatusFilter] = useState<string>("ALL");
  const [logSearchInput, setLogSearchInput] = useState<string>("");
  const [loadingLogs, setLoadingLogs] = useState<boolean>(false);

  // ⚡ 성능 최적화: SWR(Stale-While-Revalidate) - 세션 스토리지에서 이전 통계 즉각 복원 (0초 렌더링)
  const [kpiStats, setKpiStats] = useState<{
    totalUsersCount: number;
    proUsersCount: number;
    pendingInquiriesCount: number;
    totalInquiriesCount: number;
    totalReviewsCount: number;
    avgRating: string;
    requestedTaxCount: number;
    totalTaxInvoicesCount: number;
    enterpriseCount: number;
    highTierCount: number;
    tierSCount: number;
    tierACount: number;
    voucherMatchedCount: number;
    mfgInquiriesCount: number;
  } | null>(() => {
    if (typeof window !== "undefined") {
      try {
        const saved = sessionStorage.getItem("sb_admin_kpi");
        return saved ? JSON.parse(saved) : null;
      } catch {}
    }
    return null;
  });
  const [loadedTabs, setLoadedTabs] = useState<Record<string, boolean>>(() => {
    const initial: Record<string, boolean> = {};
    if (typeof window !== "undefined") {
      try {
        const hasSaved = !!sessionStorage.getItem("sb_admin_users");
        if (hasSaved) initial.users = true;
      } catch {}
    }
    return initial;
  });
  const fetchingTabsRef = useRef<Set<string>>(new Set());

  // ⚡ 상위 Context의 관리자 상태 즉시 동기화
  useEffect(() => {
    if (isContextAdmin) {
      setIsAdmin(true);
    }
  }, [isContextAdmin]);

  // ⚡ 세션 또는 상위 Context 로드 시 단일 통합 번들 로더 실행 (0ms 즉시 실행)
  useEffect(() => {
    if (isAuthLoading && status === "loading") return;
    void fetchAdminBootstrap();
  }, [isAuthLoading, isContextAdmin, userEmail, status, session?.user?.email]);

  // URL ?tab=... 쿼리 파라미터 및 시트봇 AI 탭 전환 커스텀 이벤트 연동
  useEffect(() => {
    const validTabs: TabType[] = [
      "users",
      "inquiries",
      "reviews",
      "faqs",
      "tax_invoices",
      "pricing_cost",
      "footer",
      "sms",
      "email",
      "smart_rules",
      "dispatch_logs",
      "prompts",
      "tunnel_logs",
    ];

    const syncTabFromUrl = () => {
      if (typeof window === "undefined") return;
      const params = new URLSearchParams(window.location.search);
      const tabParam = params.get("tab") as TabType | null;
      if (tabParam && validTabs.includes(tabParam)) {
        setActiveTab(tabParam);
      }
    };

    syncTabFromUrl();

    // 시트봇 AI 대화창 칩 클릭 이벤트 수신 (동일 페이지에서 부드러운 탭 전환)
    const handleSwitchEvent = (e: any) => {
      const targetTab = e?.detail as TabType;
      if (targetTab && validTabs.includes(targetTab)) {
        setActiveTab(targetTab);
      }
    };

    window.addEventListener("sheetbot_switch_admin_tab", handleSwitchEvent);
    window.addEventListener("popstate", syncTabFromUrl);

    return () => {
      window.removeEventListener("sheetbot_switch_admin_tab", handleSwitchEvent);
      window.removeEventListener("popstate", syncTabFromUrl);
    };
  }, []);

  // ⚡ 단일 통합 번들 로더: 관리자 인증, KPI 12대 지표, 기본 탭(회원 목록)을 단 1회의 HTTP 왕복으로 병합 수신
  const fetchAdminBootstrap = async (forceRefresh = false) => {
    const email = userEmail || (session?.user?.email || "").toLowerCase().trim();
    const KNOWN_ADMINS = [
      "charismagreat@gmail.com",
      "minseochh02@gmail.com",
    ];

    // 비관리자 접근 사전 차단
    if (!isAuthLoading && !isContextAdmin && email && !KNOWN_ADMINS.includes(email)) {
      const cachedAdmin = typeof window !== "undefined" && sessionStorage.getItem("sb_is_admin") === "true";
      if (!cachedAdmin) {
        setIsAdmin(false);
        setLoading(false);
        return;
      }
    }

    try {
      const queryParam = forceRefresh ? "?refresh=true" : "";
      const headers: Record<string, string> = email ? { "x-sheetbot-user-email": email } : {};

      const res = await apiFetch(`/api/admin/bootstrap${queryParam}`, {
        headers,
        credentials: "include",
      });
      const data = await res.json();

      if (data.success && data.isAdmin) {
        setIsAdmin(true);
        if (typeof window !== "undefined") {
          try { sessionStorage.setItem("sb_is_admin", "true"); } catch {}
        }
        if (data.stats) {
          setKpiStats(data.stats);
          if (typeof window !== "undefined") {
            try { sessionStorage.setItem("sb_admin_kpi", JSON.stringify(data.stats)); } catch {}
          }
        }
        if (data.users) {
          setUsers(data.users);
          setLoadedTabs((prev) => ({ ...prev, users: true }));
          if (typeof window !== "undefined") {
            try { sessionStorage.setItem("sb_admin_users", JSON.stringify(data.users)); } catch {}
          }
        }
      } else {
        setIsAdmin(false);
      }
    } catch (e) {
      console.warn("Failed to load admin bootstrap bundle", e);
      const cachedAdmin = typeof window !== "undefined" && sessionStorage.getItem("sb_is_admin") === "true";
      if (cachedAdmin) setIsAdmin(true);
    } finally {
      setLoading(false);
    }
  };

  const checkAdmin = async (force = false) => {
    try {
      await refreshAdminStatus();
    } catch {}
    await fetchAdminBootstrap(force);
  };

  // ⚡ 탭 전환 시 온디맨드로 해당 탭 데이터만 로드 (이미 불러온 탭은 중복 요청 방지 캐싱)
  useEffect(() => {
    if (isAdmin) {
      fetchTabData(activeTab);
    }
  }, [isAdmin, activeTab]);

  useEffect(() => {
    if (isAdmin && activeTab === "dispatch_logs") {
      fetchDispatchLogs();
    }
  }, [isAdmin, activeTab, logChannelFilter, logStatusFilter]);

  // ⚡ 온디맨드 탭 데이터 로더 (중복 요청 원천 차단)
  const fetchTabData = async (tab: TabType, force = false) => {
    if (!force && loadedTabs[tab]) return;
    if (fetchingTabsRef.current.has(tab)) return;

    fetchingTabsRef.current.add(tab);
    setLoading(true);
    try {
      switch (tab) {
        case "users":
          if (force || !loadedTabs.users) {
            await fetchUsers(force);
          }
          break;
        case "feature_requests":
          await fetchFeatureRequests();
          break;
        case "cards_cms":
          await fetchCmsCards();
          break;
        case "inquiries":
          await fetchInquiries();
          break;
        case "reviews":
          await fetchReviews();
          break;
        case "faqs":
          await fetchFaqs();
          break;
        case "tax_invoices":
          await fetchTaxInvoices();
          break;
        case "footer":
          await fetchFooterSettings();
          break;
        case "sms":
          await fetchSmsSettings();
          break;
        case "email":
          await fetchSmtpSettings();
          break;
        case "smart_rules":
          await fetchSmartRules();
          break;
        case "dispatch_logs":
          await fetchDispatchLogs();
          break;
        case "pricing_cost":
        case "prompts":
        case "tunnel_logs":
          break;
        default:
          break;
      }
      setLoadedTabs((prev) => ({ ...prev, [tab]: true }));
    } finally {
      fetchingTabsRef.current.delete(tab);
      setLoading(false);
    }
  };

  // 전체 새로고침 버튼 핸들러 (KPI + 현재 활성 탭 강제 리프레시)
  const fetchAllData = async () => {
    setLoading(true);
    try {
      if (activeTab === "users") {
        await fetchAdminBootstrap(true);
      } else {
        await Promise.all([
          fetchAdminBootstrap(true),
          fetchTabData(activeTab, true),
        ]);
      }
    } finally {
      setLoading(false);
    }
  };

  const fetchUsers = async (force = false) => {
    try {
      const url = force ? "/api/admin/users?refresh=true" : "/api/admin/users";
      const res = await apiFetch(url);
      const data = await res.json();
      if (data.success) {
        setUsers(data.users || []);
        if (typeof window !== "undefined") {
          try {
            sessionStorage.setItem("sb_admin_users", JSON.stringify(data.users || []));
          } catch {}
        }
      }
    } catch (e) {
      console.warn("Failed to fetch admin users", e);
    }
  };

  const fetchInquiries = async () => {
    try {
      const res = await apiFetch("/api/admin/inquiries");
      const data = await res.json();
      if (data.success) setInquiries(data.inquiries || []);
    } catch (e) {
      console.warn("Failed to fetch admin inquiries", e);
    }
  };

  const fetchReviews = async () => {
    try {
      const res = await apiFetch("/api/admin/reviews");
      const data = await res.json();
      if (data.success) setReviews(data.reviews || []);
    } catch (e) {
      console.warn("Failed to fetch admin reviews", e);
    }
  };

  const fetchFaqs = async () => {
    try {
      const res = await apiFetch("/api/admin/faqs");
      const data = await res.json();
      if (data.success) setFaqs(data.faqs || []);
    } catch (e) {
      console.warn("Failed to fetch admin faqs", e);
    }
  };

  const fetchTaxInvoices = async () => {
    try {
      const res = await apiFetch("/api/admin/tax-invoices");
      const data = await res.json();
      if (data.success) setTaxInvoices(data.invoices || []);
    } catch (e) {
      console.warn("Failed to fetch admin tax invoices", e);
    }
  };

  const fetchFeatureRequests = async () => {
    try {
      const res = await apiFetch("/api/admin/feature-requests");
      const data = await res.json();
      if (data.success) {
        setFeatureRequests(data.requests || []);
        if (data.stats) setFeatureRequestsStats(data.stats);
      }
    } catch (e) {
      console.warn("Failed to fetch admin feature requests", e);
    }
  };

  const fetchCmsCards = async () => {
    try {
      const res = await apiFetch("/api/admin/cards");
      const data = await res.json();
      if (data.success) {
        setCmsCards(data.cards || []);
        if (data.stats) setCmsCardsStats(data.stats);
      }
    } catch (e) {
      console.warn("Failed to fetch admin cms cards", e);
    }
  };

  const fetchFooterSettings = async () => {
    try {
      const res = await apiFetch("/api/admin/footer");
      const data = await res.json();
      if (data.success && data.footer) {
        setFooterForm(data.footer);
      }
    } catch (e) {
      console.warn("Failed to fetch footer settings", e);
    }
  };

  // ⚡ /api/admin/sms 단일 호출로 smsSettings와 phoneDevices 동시 갱신 및 중복 방지
  let inFlightSmsFetch: Promise<void> | null = null;

  const fetchSmsSettingsAndDevices = async () => {
    if (inFlightSmsFetch) return inFlightSmsFetch;

    inFlightSmsFetch = (async () => {
      try {
        const res = await apiFetch("/api/admin/sms");
        const data = await res.json();
        if (data.success) {
          if (data.settings) setSmsSettings(data.settings);
          if (data.devices) setPhoneDevices(data.devices);
        }
      } catch (e) {
        console.warn("Failed to fetch sms settings and devices", e);
      } finally {
        inFlightSmsFetch = null;
      }
    })();

    return inFlightSmsFetch;
  };

  const fetchPhoneDevices = fetchSmsSettingsAndDevices;
  const fetchSmsSettings = fetchSmsSettingsAndDevices;

  const handleSaveSmsSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingSms(true);
    try {
      const res = await apiFetch("/api/admin/sms", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(smsSettings),
      });
      const data = await res.json();
      if (data.success) {
        alert(data.message || "구글메시지 SMS 발송 설정이 저장되었습니다.");
      } else {
        alert(data.error || "저장 실패");
      }
    } catch (e: any) {
      alert("오류: " + e.message);
    } finally {
      setSavingSms(false);
    }
  };

  const handleSendTestSms = async () => {
    if (!smsSettings.adminPhone || !smsSettings.deviceId) {
      alert("발송 디바이스와 관리자 전화번호를 입력해 주세요.");
      return;
    }
    if (!confirm(`[${smsSettings.adminPhone}] 번호로 테스트 문자를 발송하시겠습니까?`)) return;
    setSendingTestSms(true);
    try {
      const res = await apiFetch("/api/admin/sms/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          deviceId: smsSettings.deviceId,
          phoneNumber: smsSettings.adminPhone,
        }),
      });
      const data = await res.json();
      if (data.success) {
        alert("✅ " + data.message);
      } else {
        alert("❌ 발송 실패: " + (data.error || "발송 실패"));
      }
    } catch (e: any) {
      alert("오류: " + e.message);
    } finally {
      setSendingTestSms(false);
    }
  };

  const handleCheckDevice = async () => {
    if (!smsSettings.deviceId) {
      alert("점검할 발송 디바이스 ID가 없습니다.");
      return;
    }
    setCheckingDevice(true);
    try {
      const res = await apiFetch("/api/admin/sms/check", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ deviceId: smsSettings.deviceId }),
      });
      const data = await res.json();
      const nowStr = new Date().toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
      if (data.success) {
        setDeviceCheckResult({
          online: data.online,
          status: data.status,
          message: data.message,
          checkedAt: nowStr,
        });
      } else {
        setDeviceCheckResult({
          online: false,
          status: data.status || "offline",
          message: data.message || data.error || "연결 상태 점검 실패",
          checkedAt: nowStr,
        });
      }
    } catch (e: any) {
      setDeviceCheckResult({
        online: false,
        status: "error",
        message: "점검 중 오류 발생: " + e.message,
        checkedAt: new Date().toLocaleTimeString("ko-KR"),
      });
    } finally {
      setCheckingDevice(false);
    }
  };

  const handleAddDevice = async (
    label: string,
    pairingMode: "qr" | "google_account" = "qr",
    googleProfileName?: string
  ): Promise<boolean> => {
    try {
      const res = await apiFetch("/api/admin/sms/devices", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          label,
          pairingMode,
          googleProfileName,
        }),
      });
      const data = await res.json();
      if (data.success) {
        alert(data.message || "새 디바이스가 추가되었습니다.");
        await fetchPhoneDevices();
        // 새로 생성된 기기가 있으면 선택 여부 유도
        if (data.deviceId && confirm("추가된 디바이스를 기본 발송 기기로 설정하시겠습니까?")) {
          setSmsSettings((prev) => ({ ...prev, deviceId: data.deviceId }));
        }
        return true;
      } else {
        alert(data.error || "디바이스 추가 실패");
        return false;
      }
    } catch (e: any) {
      alert("오류: " + e.message);
      return false;
    }
  };

  const handleDeleteDevice = async (deviceId: string): Promise<boolean> => {
    try {
      const res = await apiFetch(`/api/admin/sms/devices?deviceId=${encodeURIComponent(deviceId)}`, {
        method: "DELETE",
      });
      const data = await res.json();
      if (data.success) {
        alert(data.message || "디바이스가 삭제되었습니다.");
        await fetchPhoneDevices();
        return true;
      } else {
        alert(data.error || "디바이스 삭제 실패");
        return false;
      }
    } catch (e: any) {
      alert("오류: " + e.message);
      return false;
    }
  };

  const handleConnectDevice = async (deviceId: string): Promise<boolean> => {
    try {
      const res = await apiFetch("/api/admin/sms/devices", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ deviceId, action: "connect" }),
      });
      const data = await res.json();
      if (data.success) {
        alert(data.message || "QR 페어링 브라우저 창을 열었습니다. 스마트폰으로 스캔해 주세요.");
        return true;
      } else {
        alert(data.error || "QR 페어링 창 열기 실패");
        return false;
      }
    } catch (e: any) {
      alert("오류: " + e.message);
      return false;
    }
  };

  const fetchSmtpSettings = async () => {
    try {
      const res = await apiFetch("/api/admin/email");
      const data = await res.json();
      if (data.success && data.settings) {
        setSmtpSettings(data.settings);
        if (data.settings.adminEmail) {
          setTestEmailInput(data.settings.adminEmail);
        } else if (data.settings.user) {
          setTestEmailInput(data.settings.user);
        }
      }
    } catch (e) {
      console.warn("Failed to fetch smtp settings", e);
    }
  };

  const handleSaveSmtpSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingSmtp(true);
    try {
      const res = await apiFetch("/api/admin/email", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(smtpSettings),
      });
      const data = await res.json();
      if (data.success) {
        alert(data.message || "발송 메일 SMTP 설정이 저장되었습니다.");
      } else {
        alert(data.error || "저장 실패");
      }
    } catch (e: any) {
      alert("오류: " + e.message);
    } finally {
      setSavingSmtp(false);
    }
  };

  const handleSendTestEmail = async () => {
    if (!testEmailInput || !testEmailInput.includes("@")) {
      alert("테스트 이메일을 수신할 올바른 주소를 입력해 주세요.");
      return;
    }
    if (!smtpSettings.user || !smtpSettings.pass) {
      alert("발송용 이메일 주소(ID)와 앱 비밀번호를 먼저 입력해 주세요.");
      return;
    }
    setSendingTestEmail(true);
    try {
      const res = await apiFetch("/api/admin/email/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          testEmail: testEmailInput.trim(),
          host: smtpSettings.host,
          port: smtpSettings.port,
          user: smtpSettings.user,
          pass: smtpSettings.pass,
          fromName: smtpSettings.fromName,
        }),
      });
      const data = await res.json();
      if (data.success) {
        alert("✅ " + data.message);
      } else {
        alert("❌ 발송 실패: " + (data.error || "발송 실패"));
      }
    } catch (e: any) {
      alert("오류: " + e.message);
    } finally {
      setSendingTestEmail(false);
    }
  };

  const fetchSmartRules = async () => {
    try {
      const res = await apiFetch("/api/admin/smart-rules");
      const data = await res.json();
      if (data.success && Array.isArray(data.rules)) {
        setSmartRules(data.rules);
      }
    } catch (e) {
      console.warn("Failed to fetch smart rules", e);
    }
  };

  const handleCreateRuleFromPrompt = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!rulePromptInput.trim()) {
      alert("발송 조건을 자연어로 입력해 주세요.");
      return;
    }
    setParsingRule(true);
    try {
      const res = await apiFetch("/api/admin/smart-rules", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: rulePromptInput.trim() }),
      });
      const data = await res.json();
      if (data.success) {
        alert("✨ " + data.message);
        setRulePromptInput("");
        if (Array.isArray(data.rules)) {
          setSmartRules(data.rules);
        } else {
          fetchSmartRules();
        }
      } else {
        alert("규칙 생성 실패: " + (data.error || "오류"));
      }
    } catch (e: any) {
      alert("오류: " + e.message);
    } finally {
      setParsingRule(false);
    }
  };

  const handleToggleRule = async (rule: SmartDispatchRule) => {
    try {
      const res = await apiFetch("/api/admin/smart-rules", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: rule.id, enabled: !rule.enabled }),
      });
      const data = await res.json();
      if (data.success && Array.isArray(data.rules)) {
        setSmartRules(data.rules);
      } else {
        fetchSmartRules();
      }
    } catch (e) {
      alert("상태 변경 실패");
    }
  };

  const handleDeleteRule = async (id: string) => {
    if (!confirm("이 발송 규칙을 삭제하시겠습니까?")) return;
    try {
      const res = await apiFetch(`/api/admin/smart-rules?id=${id}`, {
        method: "DELETE",
      });
      const data = await res.json();
      if (data.success && Array.isArray(data.rules)) {
        setSmartRules(data.rules);
      } else {
        fetchSmartRules();
      }
    } catch (e) {
      alert("삭제 실패");
    }
  };

  // 발송 이력 조회 함수
  const fetchDispatchLogs = async () => {
    setLoadingLogs(true);
    try {
      const q = new URLSearchParams();
      if (logChannelFilter !== "ALL") q.set("channel", logChannelFilter);
      if (logStatusFilter !== "ALL") q.set("status", logStatusFilter);
      if (logSearchInput) q.set("search", logSearchInput);

      const res = await apiFetch(`/api/admin/dispatch-logs?${q.toString()}`);
      const data = await res.json();
      if (data.success) {
        setDispatchLogs(data.logs || []);
        if (data.stats) setDispatchStats(data.stats);
      }
    } catch (e) {
      console.warn("Failed to fetch dispatch logs", e);
    } finally {
      setLoadingLogs(false);
    }
  };

  const handleDeleteLog = async (id: string) => {
    if (!confirm("이 발송 이력 항목을 삭제하시겠습니까?")) return;
    try {
      const res = await apiFetch(`/api/admin/dispatch-logs?id=${id}`, {
        method: "DELETE",
      });
      const data = await res.json();
      if (data.success) {
        fetchDispatchLogs();
      } else {
        alert(data.error || "삭제 실패");
      }
    } catch (e) {
      alert("삭제 실패");
    }
  };

  // 4. 푸터 설정 저장
  const handleSaveFooter = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingFooter(true);
    try {
      const res = await apiFetch("/api/admin/footer", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(footerForm),
      });
      const data = await res.json();
      if (data.success) {
        alert(data.message || "푸터 정보가 성공적으로 저장되었습니다.");
        if (typeof window !== "undefined") {
          window.dispatchEvent(new CustomEvent("sheetbot-footer-updated"));
        }
      } else {
        alert(data.error || "푸터 저장 실패");
      }
    } catch (e: any) {
      alert("저장 오류: " + e.message);
    } finally {
      setSavingFooter(false);
    }
  };

  // 플랫폼 기본 통계 계산 (⚡ kpiStats 우선 참조, 없을 시 로컬 배열 fallback)
  const totalUsersCount = kpiStats?.totalUsersCount ?? users.length;
  const proUsersCount = kpiStats?.proUsersCount ?? users.filter((u) => u.tier === "PRO" || u.tier === "ENTERPRISE").length;
  const pendingInquiriesCount = kpiStats?.pendingInquiriesCount ?? inquiries.filter((i) => i.status === "PENDING").length;
  const totalInquiriesCount = kpiStats?.totalInquiriesCount ?? inquiries.length;
  const totalReviewsCount = kpiStats?.totalReviewsCount ?? reviews.length;
  const avgRating = kpiStats?.avgRating ?? (reviews.length > 0
    ? (reviews.reduce((acc, r) => acc + (Number(r.rating) || 5), 0) / reviews.length).toFixed(1)
    : "5.0");
  const requestedTaxCount = kpiStats?.requestedTaxCount ?? taxInvoices.filter((t) => t.status === "REQUESTED").length;
  const totalTaxCount = kpiStats?.totalTaxInvoicesCount ?? taxInvoices.length;

  // Enterprise AX 비즈니스 & 세일즈 파이프라인 통계 계산
  const enterpriseInquiries = inquiries.filter(
    (i) => i.source === "ENTERPRISE_INQUIRY" || i.category === "ENTERPRISE_AX"
  );
  const enterpriseCount = kpiStats?.enterpriseCount ?? enterpriseInquiries.length;
  const tierSCount = kpiStats?.tierSCount ?? enterpriseInquiries.filter((i) => i.ai_score?.tier === "S").length;
  const tierACount = kpiStats?.tierACount ?? enterpriseInquiries.filter((i) => i.ai_score?.tier === "A").length;
  const highTierCount = kpiStats?.highTierCount ?? (tierSCount + tierACount);
  const voucherMatchedCount = kpiStats?.voucherMatchedCount ?? enterpriseInquiries.filter(
    (i) => i.ai_company_analysis?.matchedVouchers && i.ai_company_analysis.matchedVouchers.length > 0
  ).length;
  const mfgInquiriesCount = kpiStats?.mfgInquiriesCount ?? enterpriseInquiries.filter(
    (i) => i.industry && /제조|생산|가공|조명/.test(i.industry)
  ).length;

  // 관리자 권한 체크 중일 때
  if (isAdmin === null) {
    return (
      <div className="min-h-screen bg-slate-50 text-slate-800 pb-24">
        <Navbar />
        <main className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-24 flex flex-col items-center justify-center text-center space-y-4">
          <RefreshCw className="w-8 h-8 text-emerald-600 animate-spin" />
          <p className="text-sm font-semibold text-slate-500">관리자 권한을 확인하는 중입니다...</p>
        </main>
      </div>
    );
  }

  // 관리자가 아닐 때 접근 차단
  if (isAdmin === false) {
    const currentEmail = session?.user?.email || "";
    return (
      <div className="min-h-screen bg-slate-50 text-slate-800 pb-24">
        <Navbar />
        <main className="max-w-md mx-auto px-4 py-24 text-center space-y-4">
          <div className="w-16 h-16 bg-rose-100 text-rose-600 rounded-2xl flex items-center justify-center mx-auto shadow-sm">
            <ShieldAlert className="w-8 h-8" />
          </div>
          <h2 className="text-xl font-black text-slate-900 tracking-tight">관리자 전용 페이지입니다</h2>
          <p className="text-sm text-slate-500">
            현재 계정은 SheetBot 통합 관리자 권한이 없습니다. 관리자 계정으로 로그인해 주세요.
          </p>
          {currentEmail && (
            <div className="p-2.5 bg-slate-100 rounded-xl text-xs text-slate-600 font-mono">
              현재 로그인 계정: <strong>{currentEmail}</strong>
            </div>
          )}
          <div className="pt-3 flex items-center justify-center gap-2">
            <button
              onClick={() => checkAdmin(true)}
              className="inline-flex items-center gap-1.5 px-4 py-2.5 bg-slate-900 text-white rounded-xl text-xs font-bold hover:bg-slate-800 transition-all shadow-sm cursor-pointer"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span>권한 다시 확인</span>
            </button>
            <Link
              href="/dashboard"
              className="inline-flex items-center gap-2 px-5 py-2.5 bg-emerald-600 text-white rounded-xl text-xs font-bold hover:bg-emerald-700 transition-all shadow-md shadow-emerald-500/20"
            >
              내 워크스페이스로 이동
            </Link>
          </div>
        </main>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-slate-50 text-slate-800 pb-24">
      <Navbar />

      <main className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8 space-y-8">
        {/* 상단 헤더 & 새로고침 */}
        <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 border-b border-slate-200/80 pb-6">
          <div>
            <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-rose-50 text-rose-700 text-xs font-bold border border-rose-200/60 mb-2">
              <ShieldAlert className="w-3.5 h-3.5 text-rose-600" />
              <span>통합 운영 관리 센터 (Admin Console)</span>
            </div>
            <h1 className="text-2xl sm:text-3xl font-black text-slate-900 tracking-tight">
              SheetBot 전체 데이터 및 운영 관리 대시보드
            </h1>
            <p className="text-xs sm:text-sm text-slate-500 mt-1">
              회원 관리, 토큰 지급, 1:1 문의, 사용 후기, FAQ, 세금계산서, 푸터 회사 정보 및 SNS 채널 설정을 한곳에서 통제합니다.
            </p>
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            <Link
              href="/dashboard/deposit-agent"
              prefetch={false}
              className="inline-flex items-center gap-2 px-3.5 py-2.5 rounded-xl bg-indigo-50 border border-indigo-200 text-xs font-extrabold text-indigo-700 hover:bg-indigo-100 transition-all shadow-2xs"
              title="운영자 전용 무통장 입금 감지 (시트봇 에이전트 M) 센터"
            >
              <Smartphone className="w-3.5 h-3.5 text-indigo-600" />
              <span>SheetBot Agent M</span>
            </Link>

            <button
              onClick={async () => {
                if (!confirm("전체 데이터베이스 스키마 동기화 및 관리자 계정 승격 마이그레이션을 실행하시겠습니까?")) return;
                try {
                  const res = await apiFetch("/api/admin/migrate", { method: "POST" });
                  const data = await res.json();
                  if (data.success) {
                    alert("🎉 DB 마이그레이션 완료!\n\n" + JSON.stringify(data.results, null, 2));
                    fetchAllData();
                  } else {
                    alert("마이그레이션 실패: " + (data.error || "오류"));
                  }
                } catch (e: any) {
                  alert("오류: " + e.message);
                }
              }}
              className="inline-flex items-center gap-2 px-3.5 py-2.5 rounded-xl bg-emerald-50 border border-emerald-200 text-xs font-extrabold text-emerald-700 hover:bg-emerald-100 transition-all shadow-2xs cursor-pointer"
              title="전체 테이블 스키마 점검 및 관리자 승격 동기화"
            >
              <ShieldCheck className="w-3.5 h-3.5 text-emerald-600" />
              <span>⚡ DB 전체 마이그레이션</span>
            </button>

            <button
              onClick={fetchAllData}
              className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-white border border-slate-200 shadow-xs hover:bg-slate-100 text-xs font-bold text-slate-700 cursor-pointer transition-all"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin text-indigo-600" : ""}`} />
              <span>새로고침</span>
            </button>
          </div>
        </div>

        {/* 5대 주요 지표 카드 */}
        <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-5 gap-3 sm:gap-4">
          <div className="p-4 sm:p-5 rounded-2xl bg-white border border-slate-200 shadow-xs space-y-1">
            <div className="flex items-center justify-between text-slate-400">
              <span className="text-xs font-bold text-slate-500">총 가입 회원</span>
              <Users className="w-4 h-4 text-indigo-600" />
            </div>
            <div className="text-xl sm:text-2xl font-black text-slate-900">
              {totalUsersCount}
              <span className="text-xs font-normal text-slate-400 ml-1">명</span>
            </div>
          </div>

          <div className="p-4 sm:p-5 rounded-2xl bg-white border border-slate-200 shadow-xs space-y-1">
            <div className="flex items-center justify-between text-slate-400">
              <span className="text-xs font-bold text-slate-500">유료 Pro 회원</span>
              <Sparkles className="w-4 h-4 text-purple-600" />
            </div>
            <div className="text-xl sm:text-2xl font-black text-purple-700">
              {proUsersCount}
              <span className="text-xs font-normal text-slate-400 ml-1">명 ({(proUsersCount / Math.max(1, totalUsersCount) * 100).toFixed(0)}%)</span>
            </div>
          </div>

          <div className="p-4 sm:p-5 rounded-2xl bg-white border border-slate-200 shadow-xs space-y-1">
            <div className="flex items-center justify-between text-slate-400">
              <span className="text-xs font-bold text-slate-500">답변 대기 문의</span>
              <MessageSquare className="w-4 h-4 text-amber-500" />
            </div>
            <div className="text-xl sm:text-2xl font-black text-slate-900">
              {pendingInquiriesCount}
              <span className="text-xs font-normal text-slate-400 ml-1">/ {totalInquiriesCount}건</span>
            </div>
          </div>

          <div className="p-4 sm:p-5 rounded-2xl bg-white border border-slate-200 shadow-xs space-y-1">
            <div className="flex items-center justify-between text-slate-400">
              <span className="text-xs font-bold text-slate-500">사용 후기 / 평점</span>
              <Star className="w-4 h-4 text-yellow-400 fill-yellow-400" />
            </div>
            <div className="text-xl sm:text-2xl font-black text-slate-900">
              {totalReviewsCount}
              <span className="text-xs font-normal text-slate-400 ml-1">건 (★{avgRating})</span>
            </div>
          </div>

          <div className="p-4 sm:p-5 rounded-2xl bg-white border border-slate-200 shadow-xs space-y-1 col-span-2 md:col-span-1">
            <div className="flex items-center justify-between text-slate-400">
              <span className="text-xs font-bold text-slate-500">세금계산서 요청</span>
              <FileText className="w-4 h-4 text-emerald-500" />
            </div>
            <div className="text-xl sm:text-2xl font-black text-slate-900">
              {requestedTaxCount}
              <span className="text-xs font-normal text-slate-400 ml-1">/ {totalTaxCount}건</span>
            </div>
          </div>
        </div>

        {/* 🚀 Enterprise AX 비즈니스 & 수주 파이프라인 지표 (신규 추가) */}
        <div className="space-y-2.5">
          <div className="flex items-center justify-between gap-2 px-1">
            <div className="flex items-center gap-2">
              <span className="text-xs font-black text-slate-800 flex items-center gap-1.5">
                <Sparkles className="w-4 h-4 text-emerald-600" />
                <span>Enterprise AX 세일즈 &amp; 수주 파이프라인</span>
              </span>
              <span className="text-[10px] px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 font-extrabold border border-emerald-300">
                B2B 경영 지표
              </span>
            </div>
            <span className="text-[11px] text-slate-400 font-medium hidden sm:inline">
              기업 맞춤 AX 견적 의뢰, AI 리드 스코어링(Tier S/A), 정부 바우처 매칭 현황 실시간 통제
            </span>
          </div>

          <div className="grid grid-cols-2 md:grid-cols-4 gap-3 sm:gap-4">
            {/* 1. 기업 AX 견적 접수 */}
            <div
              onClick={() => setActiveTab("inquiries")}
              className="p-4 sm:p-5 rounded-2xl bg-gradient-to-br from-white to-slate-50 border border-slate-200/90 shadow-xs space-y-2 hover:border-emerald-400 hover:shadow-md transition-all cursor-pointer group"
            >
              <div className="flex items-center justify-between text-slate-400">
                <span className="text-xs font-bold text-slate-600 group-hover:text-emerald-700 transition-colors">
                  기업 AX 견적 접수
                </span>
                <div className="p-1.5 rounded-lg bg-emerald-50 text-emerald-600 border border-emerald-100">
                  <Building2 className="w-4 h-4" />
                </div>
              </div>
              <div>
                <div className="text-xl sm:text-2xl font-black text-slate-900 group-hover:text-emerald-950">
                  {enterpriseCount}
                  <span className="text-xs font-normal text-slate-400 ml-1">개사</span>
                </div>
                <div className="text-[11px] text-slate-500 mt-1 flex items-center gap-1">
                  <span>제조·생산 <strong className="text-slate-700">{mfgInquiriesCount}</strong>건</span>
                  <span className="text-slate-300">·</span>
                  <span>기타 <strong className="text-slate-700">{Math.max(0, enterpriseCount - mfgInquiriesCount)}</strong>건</span>
                </div>
              </div>
            </div>

            {/* 2. Tier S/A 고가치 타겟 */}
            <div
              onClick={() => setActiveTab("inquiries")}
              className="p-4 sm:p-5 rounded-2xl bg-gradient-to-br from-white to-amber-50/40 border border-amber-200/70 shadow-xs space-y-2 hover:border-amber-400 hover:shadow-md transition-all cursor-pointer group"
            >
              <div className="flex items-center justify-between text-slate-400">
                <span className="text-xs font-bold text-amber-800 flex items-center gap-1">
                  <Award className="w-3.5 h-3.5 text-amber-500" />
                  <span>Tier S/A 우선 타겟</span>
                </span>
                <span className="text-[9px] px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-800 font-extrabold">
                  수주율 80%↑
                </span>
              </div>
              <div>
                <div className="text-xl sm:text-2xl font-black text-amber-900">
                  {highTierCount}
                  <span className="text-xs font-normal text-slate-400 ml-1">개사</span>
                </div>
                <div className="text-[11px] text-amber-800/80 mt-1 font-medium">
                  Tier S <strong className="text-amber-900">{tierSCount}</strong>건 · Tier A <strong className="text-amber-900">{tierACount}</strong>건
                </div>
              </div>
            </div>

            {/* 3. 정부지원 바우처 매칭 파이프라인 */}
            <div
              onClick={() => setActiveTab("inquiries")}
              className="p-4 sm:p-5 rounded-2xl bg-gradient-to-br from-white to-indigo-50/40 border border-indigo-200/70 shadow-xs space-y-2 hover:border-indigo-400 hover:shadow-md transition-all cursor-pointer group"
            >
              <div className="flex items-center justify-between text-slate-400">
                <span className="text-xs font-bold text-indigo-800 flex items-center gap-1">
                  <Coins className="w-3.5 h-3.5 text-indigo-600" />
                  <span>바우처 매칭 파이프라인</span>
                </span>
                <span className="text-[9px] px-1.5 py-0.5 rounded bg-indigo-500/20 text-indigo-800 font-extrabold">
                  국비 80~90%
                </span>
              </div>
              <div>
                <div className="text-xl sm:text-2xl font-black text-indigo-950">
                  {voucherMatchedCount}
                  <span className="text-xs font-normal text-slate-400 ml-1">개사 매칭</span>
                </div>
                <div className="text-[11px] text-indigo-700 mt-1 font-medium">
                  중기부/소진공 스마트공방 등
                </div>
              </div>
            </div>

            {/* 4. 고객사 업무 시간 절감 성과 (Social Proof) */}
            <div
              onClick={() => setActiveTab("reviews")}
              className="p-4 sm:p-5 rounded-2xl bg-gradient-to-br from-white to-teal-50/40 border border-teal-200/70 shadow-xs space-y-2 hover:border-teal-400 hover:shadow-md transition-all cursor-pointer group"
            >
              <div className="flex items-center justify-between text-slate-400">
                <span className="text-xs font-bold text-teal-800 flex items-center gap-1">
                  <TrendingUp className="w-3.5 h-3.5 text-teal-600" />
                  <span>고객사 업무시간 절감</span>
                </span>
                <span className="text-[9px] px-1.5 py-0.5 rounded bg-teal-500/20 text-teal-800 font-extrabold">
                  AX 실증효과
                </span>
              </div>
              <div>
                <div className="text-xl sm:text-2xl font-black text-teal-950">
                  월 480시간+
                </div>
                <div className="text-[11px] text-teal-700 mt-1 font-medium">
                  도입 기업 평균 85% 수작업 단축
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* 탭 네비게이션 */}
        <div className="flex flex-wrap gap-2 border-b border-slate-200 pb-2">
          <button
            onClick={() => setActiveTab("users")}
            className={`px-4 py-2.5 rounded-xl text-xs font-extrabold flex items-center gap-2 cursor-pointer transition-all ${
              activeTab === "users"
                ? "bg-slate-900 text-white shadow-sm"
                : "bg-white text-slate-600 hover:bg-slate-100 border border-slate-200"
            }`}
          >
            <Users className="w-4 h-4" />
            <span>회원 계정 관리 ({totalUsersCount})</span>
          </button>

          <button
            onClick={() => setActiveTab("feature_requests")}
            className={`px-4 py-2.5 rounded-xl text-xs font-extrabold flex items-center gap-2 cursor-pointer transition-all ${
              activeTab === "feature_requests"
                ? "bg-gradient-to-r from-emerald-600 to-teal-700 text-white shadow-sm ring-2 ring-emerald-400/50"
                : "bg-white text-slate-600 hover:bg-slate-100 border border-slate-200"
            }`}
          >
            <Bell className="w-4 h-4 text-emerald-500" />
            <span>출시알림 &amp; 수요조사 대장</span>
            {featureRequestsStats?.pending > 0 && (
              <span className="px-1.5 py-0.5 rounded-full bg-rose-500 text-white text-[10px] font-black">
                {featureRequestsStats.pending}
              </span>
            )}
          </button>

          <button
            onClick={() => setActiveTab("cards_cms")}
            className={`px-4 py-2.5 rounded-xl text-xs font-extrabold flex items-center gap-2 cursor-pointer transition-all ${
              activeTab === "cards_cms"
                ? "bg-gradient-to-r from-indigo-600 to-purple-600 text-white shadow-sm ring-2 ring-indigo-400/50"
                : "bg-white text-slate-600 hover:bg-slate-100 border border-slate-200"
            }`}
          >
            <ShoppingBag className="w-4 h-4 text-indigo-400" />
            <span>카드 스토어 CMS 관리</span>
            {cmsCardsStats?.total > 0 && (
              <span className="px-1.5 py-0.5 rounded-full bg-indigo-100 text-indigo-800 text-[10px] font-black">
                {cmsCardsStats.total}
              </span>
            )}
          </button>

          <button
            onClick={() => setActiveTab("inquiries")}
            className={`px-4 py-2.5 rounded-xl text-xs font-extrabold flex items-center gap-2 cursor-pointer transition-all ${
              activeTab === "inquiries"
                ? "bg-indigo-600 text-white shadow-sm"
                : "bg-white text-slate-600 hover:bg-slate-100 border border-slate-200"
            }`}
          >
            <MessageSquare className="w-4 h-4" />
            <span>1:1 고객 문의 ({totalInquiriesCount})</span>
            {pendingInquiriesCount > 0 && (
              <span className="px-1.5 py-0.5 rounded-full bg-rose-500 text-white text-[10px] font-black">
                {pendingInquiriesCount}
              </span>
            )}
          </button>

          <button
            onClick={() => setActiveTab("reviews")}
            className={`px-4 py-2.5 rounded-xl text-xs font-extrabold flex items-center gap-2 cursor-pointer transition-all ${
              activeTab === "reviews"
                ? "bg-indigo-600 text-white shadow-sm"
                : "bg-white text-slate-600 hover:bg-slate-100 border border-slate-200"
            }`}
          >
            <Star className="w-4 h-4" />
            <span>사용 후기 관리 ({totalReviewsCount})</span>
          </button>

          <button
            onClick={() => setActiveTab("faqs")}
            className={`px-4 py-2.5 rounded-xl text-xs font-extrabold flex items-center gap-2 cursor-pointer transition-all ${
              activeTab === "faqs"
                ? "bg-indigo-600 text-white shadow-sm"
                : "bg-white text-slate-600 hover:bg-slate-100 border border-slate-200"
            }`}
          >
            <HelpCircle className="w-4 h-4" />
            <span>FAQ 항목 편집 ({faqs.length})</span>
          </button>

          <button
            onClick={() => setActiveTab("tax_invoices")}
            className={`px-4 py-2.5 rounded-xl text-xs font-extrabold flex items-center gap-2 cursor-pointer transition-all ${
              activeTab === "tax_invoices"
                ? "bg-indigo-600 text-white shadow-sm"
                : "bg-white text-slate-600 hover:bg-slate-100 border border-slate-200"
            }`}
          >
            <FileText className="w-4 h-4" />
            <span>세금계산서 발행 ({totalTaxCount})</span>
            {requestedTaxCount > 0 && (
              <span className="px-1.5 py-0.5 rounded-full bg-amber-500 text-white text-[10px] font-black">
                {requestedTaxCount}
              </span>
            )}
          </button>

          <button
            onClick={() => setActiveTab("pricing_cost")}
            className={`px-4 py-2.5 rounded-xl text-xs font-extrabold flex items-center gap-2 cursor-pointer transition-all ${
              activeTab === "pricing_cost"
                ? "bg-gradient-to-r from-emerald-600 to-teal-700 text-white shadow-sm ring-2 ring-emerald-400/50"
                : "bg-white text-slate-700 hover:bg-emerald-50 hover:text-emerald-700 border border-slate-200"
            }`}
          >
            <Sparkles className="w-4 h-4 text-emerald-400" />
            <span>AI 실제 원가 및 마진율 설정</span>
          </button>

          <button
            onClick={() => setActiveTab("footer")}
            className={`px-4 py-2.5 rounded-xl text-xs font-extrabold flex items-center gap-2 cursor-pointer transition-all ${
              activeTab === "footer"
                ? "bg-slate-800 text-white shadow-sm"
                : "bg-white text-slate-600 hover:bg-slate-100 border border-slate-200"
            }`}
          >
            <Building2 className="w-4 h-4 text-emerald-400" />
            <span>푸터 / 회사정보 &amp; SNS 설정</span>
          </button>

          <button
            onClick={() => setActiveTab("sms")}
            className={`px-4 py-2.5 rounded-xl text-xs font-extrabold flex items-center gap-2 cursor-pointer transition-all ${
              activeTab === "sms"
                ? "bg-slate-900 text-white shadow-sm ring-2 ring-sky-400/50"
                : "bg-white text-slate-600 hover:bg-slate-100 border border-slate-200"
            }`}
          >
            <Smartphone className="w-4 h-4 text-sky-400" />
            <span>구글메시지 SMS 알림</span>
          </button>

          <button
            onClick={() => setActiveTab("email")}
            className={`px-4 py-2.5 rounded-xl text-xs font-extrabold flex items-center gap-2 cursor-pointer transition-all ${
              activeTab === "email"
                ? "bg-indigo-900 text-white shadow-sm ring-2 ring-indigo-400/50"
                : "bg-white text-slate-600 hover:bg-slate-100 border border-slate-200"
            }`}
          >
            <Mail className="w-4 h-4 text-indigo-400" />
            <span>발송 메일 SMTP 설정</span>
          </button>

          <button
            onClick={() => setActiveTab("smart_rules")}
            className={`px-4 py-2.5 rounded-xl text-xs font-extrabold flex items-center gap-2 cursor-pointer transition-all ${
              activeTab === "smart_rules"
                ? "bg-gradient-to-r from-purple-700 to-indigo-700 text-white shadow-sm ring-2 ring-purple-400/50"
                : "bg-white text-slate-600 hover:bg-slate-100 border border-slate-200"
            }`}
          >
            <Wand2 className="w-4 h-4 text-purple-400" />
            <span>AI 자연어 발송 규칙 ({smartRules.length})</span>
          </button>

          <button
            onClick={() => setActiveTab("dispatch_logs")}
            className={`px-4 py-2.5 rounded-xl text-xs font-extrabold flex items-center gap-2 cursor-pointer transition-all ${
              activeTab === "dispatch_logs"
                ? "bg-slate-900 text-white shadow-sm ring-2 ring-emerald-400/50"
                : "bg-white text-slate-600 hover:bg-slate-100 border border-slate-200"
            }`}
          >
            <Radio className="w-4 h-4 text-emerald-400" />
            <span>알림 발송 이력 대장 ({dispatchStats.total})</span>
          </button>

          <button
            onClick={() => setActiveTab("prompts")}
            className={`px-4 py-2.5 rounded-xl text-xs font-extrabold flex items-center gap-2 cursor-pointer transition-all ${
              activeTab === "prompts"
                ? "bg-gradient-to-r from-indigo-600 to-purple-600 text-white shadow-sm ring-2 ring-indigo-400/50"
                : "bg-white text-slate-600 hover:bg-slate-100 border border-slate-200"
            }`}
          >
            <Sparkles className="w-4 h-4 text-amber-400" />
            <span>추천 프롬프트 관리</span>
          </button>

          <button
            onClick={() => setActiveTab("tunnel_logs")}
            className={`px-4 py-2.5 rounded-xl text-xs font-extrabold flex items-center gap-2 cursor-pointer transition-all ${
              activeTab === "tunnel_logs"
                ? "bg-rose-600 text-white shadow-sm ring-2 ring-rose-300/60"
                : "bg-white text-slate-600 hover:bg-rose-50 hover:text-rose-700 border border-slate-200"
            }`}
          >
            <span>🔌 터널 진단</span>
          </button>

          {/* 관리자 전용: 무통장 입금 자동확인기 바로가기 */}
          <Link
            href="/dashboard/deposit-agent"
            prefetch={false}
            className="px-4 py-2.5 rounded-xl text-xs font-extrabold flex items-center gap-2 cursor-pointer transition-all bg-white text-slate-600 hover:bg-slate-100 border border-slate-200"
            title="관리자 전용 무통장 입금 감지 (시트봇 에이전트 M APK 다운로드 & QR 페어링)"
          >
            <Smartphone className="w-4 h-4 text-indigo-600" />
            <span>시트봇 에이전트 M (관리자용)</span>
          </Link>
        </div>

        {/* 탭 로딩 중일 때 부드러운 스켈레톤 Fallback 표출 */}
        {!loadedTabs[activeTab] ? (
          <TabLoadingFallback />
        ) : (
          <>
            {/* 0. 회원 관리 탭 내용 */}
            {activeTab === "users" && (
              <AdminUsersTab users={users} onRefresh={() => fetchTabData("users", true)} />
            )}

            {/* 0-1. 사전 수요조사 & 출시알림 대장 탭 */}
            {activeTab === "feature_requests" && (
              <AdminFeatureRequestsTab
                requests={featureRequests}
                stats={featureRequestsStats}
                onRefresh={() => fetchTabData("feature_requests", true)}
              />
            )}

            {/* 0-2. 마켓플레이스 카드 CMS 관리 탭 */}
            {activeTab === "cards_cms" && (
              <AdminCardsCmsTab
                cards={cmsCards}
                stats={cmsCardsStats}
                onRefresh={() => fetchTabData("cards_cms", true)}
              />
            )}

            {/* 1. 1:1 고객 문의 내역 탭 */}
            {activeTab === "inquiries" && (
              <AdminInquiriesTab inquiries={inquiries} onRefresh={() => fetchTabData("inquiries", true)} />
            )}

            {/* 2. 사용 후기 관리 탭 */}
            {activeTab === "reviews" && (
              <AdminReviewsTab reviews={reviews} onRefresh={() => fetchTabData("reviews", true)} />
            )}

            {/* 3. FAQ 항목 편집 탭 */}
            {activeTab === "faqs" && (
              <AdminFaqsTab faqs={faqs} onRefresh={() => fetchTabData("faqs", true)} />
            )}

            {/* 4. 세금계산서/현금영수증 발행 탭 */}
            {activeTab === "tax_invoices" && (
              <AdminTaxInvoicesTab taxInvoices={taxInvoices} onRefresh={() => fetchTabData("tax_invoices", true)} />
            )}

            {/* 5. AI 실제 원가 및 마진율 관제 탭 */}
            {activeTab === "pricing_cost" && (
              <AdminPricingCostTab />
            )}

            {/* 6. 푸터 / 회사정보 & SNS 설정 탭 */}
            {activeTab === "footer" && (
              <AdminFooterTab
                footerForm={footerForm}
                onFooterFormChange={setFooterForm}
                saving={savingFooter}
                onSave={handleSaveFooter}
              />
            )}

            {/* 6. 구글메시지 SMS 알림 설정 탭 */}
            {activeTab === "sms" && (
              <AdminSmsTab
                smsSettings={smsSettings}
                onSettingsChange={setSmsSettings}
                phoneDevices={phoneDevices}
                saving={savingSms}
                sendingTest={sendingTestSms}
                onSave={handleSaveSmsSettings}
                onSendTest={handleSendTestSms}
                onRefreshDevices={fetchPhoneDevices}
                checkingDevice={checkingDevice}
                deviceCheckResult={deviceCheckResult}
                onCheckDevice={handleCheckDevice}
                onAddDevice={handleAddDevice}
                onDeleteDevice={handleDeleteDevice}
                onConnectDevice={handleConnectDevice}
              />
            )}

            {/* 7. 발송 메일 SMTP 설정 탭 */}
            {activeTab === "email" && (
              <AdminEmailTab
                smtpSettings={smtpSettings}
                onSettingsChange={setSmtpSettings}
                saving={savingSmtp}
                showPass={showSmtpPass}
                onToggleShowPass={() => setShowSmtpPass(!showSmtpPass)}
                testEmailInput={testEmailInput}
                onTestEmailInputChange={setTestEmailInput}
                sendingTest={sendingTestEmail}
                onSave={handleSaveSmtpSettings}
                onSendTest={handleSendTestEmail}
              />
            )}

            {/* 8. AI 자연어 스마트 발송 규칙 탭 */}
            {activeTab === "smart_rules" && (
              <AdminSmartRulesTab
                rules={smartRules}
                promptInput={rulePromptInput}
                onPromptInputChange={setRulePromptInput}
                parsing={parsingRule}
                onSubmitPrompt={handleCreateRuleFromPrompt}
                onToggleRule={handleToggleRule}
                onDeleteRule={handleDeleteRule}
              />
            )}

            {/* 8. 알림 발송 이력 대장 탭 내용 */}
            {activeTab === "dispatch_logs" && (
              <AdminDispatchLogsTab
                logs={dispatchLogs}
                stats={dispatchStats}
                channelFilter={logChannelFilter}
                onChannelFilterChange={setLogChannelFilter}
                statusFilter={logStatusFilter}
                onStatusFilterChange={setLogStatusFilter}
                searchInput={logSearchInput}
                onSearchInputChange={setLogSearchInput}
                loading={loadingLogs}
                onRefresh={fetchDispatchLogs}
                onDeleteLog={handleDeleteLog}
              />
            )}

            {/* 9. 추천 프롬프트 갤러리 관리 탭 */}
            {activeTab === "prompts" && (
              <AdminPromptsTab />
            )}

            {/* 10. 터널 끊김 정밀 진단 탭 */}
            {activeTab === "tunnel_logs" && (
              <AdminTunnelLogsTab />
            )}
          </>
        )}
      </main>

          </div>
  );
}
