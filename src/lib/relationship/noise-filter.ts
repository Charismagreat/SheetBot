/**
 * 🔇 시트봇 관계 코파일럿 공지 · 자동 알림톡 · 광고 · 시스템 메시지 자동 필터링 엔진
 *
 * - 개인정보 이용내역 통지, 약관 변경, 인증번호, 배송/결제 자동 알림, 마케팅 광고 등
 *   실제 대인 관계가 아닌 일방적 기업/시스템 공지를 분석 대상에서 원천 제외합니다.
 */

const NOISE_SENDER_PATTERNS: RegExp[] = [
  /고객센터|상담센터|알림톡|알림서비스|발신전용|자동발송|공지사항/i,
  /no[-_.]?reply|noreply|mailer-daemon|donotreply|notification@/i,
  /나와의\s*채팅|^파일$|^첨부파일$|^[주유사재합]$/i,
  /^1[568]\d{2}[-.\s]?\d{4}$/,
  /밀리의서재|넷플릭스|유튜브|웨이브|티빙|쿠팡|배달의민족|요기요|마켓컬리|컬리|무신사|올리브영|스타벅스|당근마켓|오늘의집/i,
  /카카오페이|카카오뱅크|카카오T|카카오맵|카카오쇼핑|카카오톡\s*지갑|카카오\s*인증서|네이버페이|네이버쇼핑|토스뱅크|토스증권|페이코/i,
  /신한카드|현대카드|삼성카드|국민카드|KB국민|롯데카드|하나카드|우리카드|비씨카드|BC카드|농협카드|기업은행|국민은행|신한은행|하나은행|우리은행/i,
  /SK텔레콤|SKT|KT\s?고객|LG\s?U\+|알뜰폰|국세청|정부24|국민건강보험|국민연금|도로교통공단|한국장학재단/i,
  /supabase|alibaba|aliexpress|네이버\s*클라우드|naver\s*cloud|나인하이어|ninehire|github|vercel|render\.com|cloudflare|amazon\s*web|aws|google\s*cloud|openai|anthropic|stripe|notion|figma|slack|atlassian|jira|discord|linkedin|사람인|잡코리아|원티드/i,
];

const NOISE_CONTENT_PATTERNS: RegExp[] = [
  /개인정보보호법|개인정보\s*이용\s*(및\s*)?제공\s*내역|개인정보\s*처리방침|이용약관\s*(개정|변경)/i,
  /무료\s*수신\s*거부|수신\s*거부\s*[:：]|발신\s*전용\s*(번호|메일|메시지)|회신이?\s*불가|정보통신망법/i,
  /\(광고\)|\[광고\]|\[Web발신\]|\[국외발신\]|프로모션\s*안내|할인\s*쿠폰|쿠폰이?\s*발급|포인트가?\s*적립|적립금\s*소멸/i,
  /인증번호\s*[:：\[\(]?\s*\d{4,6}|본인\s*확인\s*번호|로그인\s*알림|새로운\s*기기에서\s*로그인|2단계\s*인증/i,
  /배송이?\s*(시작|완료)|운송장\s*번호|택배\s*도착|결제가?\s*완료|카드\s*승인|자동이체\s*(출금|안내)|이용대금\s*명세서|청구서가?\s*도착/i,
  /본\s*안내는\s*\d{4}년|회원님의\s*(개인정보|포인트|등급|구독|결제)/i,
];

const HUMAN_BUSINESS_OVERRIDE_PATTERNS: RegExp[] = [
  /견적서|발주서|계약서|세금계산서|납품\s*일정|미팅\s*일정|통화\s*부탁|연락\s*부탁|대표님|팀장님|과장님|부장님|이사님|선입금|개인계좌/i,
];

export function detectAutomatedNoticeReason(
  contactName?: string | null,
  evidenceText?: string | null
): string | null {
  const name = String(contactName || "").trim();
  const text = String(evidenceText || "").trim();
  const hasHumanBiz = HUMAN_BUSINESS_OVERRIDE_PATTERNS.some((re) => re.test(text));

  for (const re of NOISE_SENDER_PATTERNS) {
    if (re.test(name)) return `자동 알림·기업 공지 발신자(${name})`;
  }
  if (!hasHumanBiz) {
    for (const re of NOISE_CONTENT_PATTERNS) {
      if (re.test(text)) return "일반 공지·법정 고지·자동 알림 메시지";
    }
  }
  return null;
}

export function isAutomatedNoticeOrSpam(
  contactName?: string | null,
  evidenceText?: string | null
): boolean {
  return detectAutomatedNoticeReason(contactName, evidenceText) !== null;
}
