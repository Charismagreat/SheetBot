import {
  createTable,
  queryTable,
  insertRows,
  listTables,
  getTableSchema,
  executeSQL,
  callUserDataTool,
} from './egdesk-helpers';

export { queryTable, insertRows };

let isDbInitialized = false;
let dbInitPromise: Promise<void> | null = null;

// 공통 7종 감사 컬럼 명세
const AUDIT_COLUMNS = [
  { name: 'uuid', type: 'TEXT' },
  { name: 'updated_at', type: 'TEXT' },
  { name: 'updated_by', type: 'TEXT' },
  { name: 'deleted_at', type: 'TEXT' },
  { name: 'deleted_by', type: 'TEXT' },
  { name: 'restored_at', type: 'TEXT' },
  { name: 'restored_by', type: 'TEXT' },
];

/**
 * 실제 물리 SQLite 테이블 존재 여부를 검사하고 누락된 감사 컬럼을 주입하여 안전하게 생성하는 헬퍼
 */
export async function safeCreateTable(displayName: string, columns: any[], options: { tableName: string }) {
  const tableName = options.tableName;

  // 1. 감사 컬럼 주입
  for (const aCol of AUDIT_COLUMNS) {
    const exists = columns.some((c) => c.name.toLowerCase() === aCol.name.toLowerCase());
    if (!exists) {
      columns.push({ ...aCol });
    }
  }

  // 2. primaryKey 필드 제거 (EGDesk user_data_create_table 도구 파라미터 규격 준수)
  const sanitizedColumns = columns.map((c) => {
    const { primaryKey, ...rest } = c;
    return rest;
  });

  // 3. 실제 SQLite 물리 테이블 존재 여부 2중 검증 (sqlite_master 검사)
  let physicalExists = false;
  try {
    const masterRes = await executeSQL(`SELECT name FROM sqlite_master WHERE type='table' AND name='${tableName}';`);
    physicalExists = (masterRes.rows || []).length > 0;
  } catch (err) {
    physicalExists = false;
  }

  // 4. 물리 테이블이 없는 경우: 혹시 남아있을 수 있는 유령 메타데이터 삭제 후 정상 생성
  if (!physicalExists) {
    try {
      await callUserDataTool('user_data_delete_table', { tableName });
    } catch {}

    try {
      await createTable(displayName, sanitizedColumns, options);
      console.log(`[Setup-DB] ✅ Successfully created physical table: "${tableName}"`);
    } catch (createErr: any) {
      console.warn(`[Setup-DB] Table create warning for "${tableName}":`, createErr.message);
    }
  }
}

/**
 * 레거시 system_settings에 저장된 JSON 데이터를 정규 테이블로 무손실 마이그레이션
 */
async function migrateLegacySettingsData() {
  try {
    // 1. system_settings 테이블에서 sheetbot_projects_% 및 sheetbot_schedules_% 조회
    const settingsRes = await queryTable('system_settings', { limit: 500 }).catch(() => ({ rows: [] }));
    const rows = settingsRes.rows || [];

    for (const row of rows) {
      const key = String(row.key || '');
      const valStr = String(row.value || '[]');

      // 프로젝트 마이그레이션
      if (key.startsWith('sheetbot_projects_')) {
        const userEmail = key.replace('sheetbot_projects_', '');
        try {
          const legacyProjects: any[] = JSON.parse(valStr);
          if (Array.isArray(legacyProjects) && legacyProjects.length > 0) {
            for (const p of legacyProjects) {
              // 이미 신규 테이블에 존재하는지 확인
              const existCheck = await queryTable('sheetbot_projects', {
                filters: { id: p.id },
                limit: 1,
              }).catch(() => ({ rows: [] }));

              if (!existCheck.rows || existCheck.rows.length === 0) {
                await insertRows('sheetbot_projects', [
                  {
                    id: p.id,
                    user_email: p.userEmail || userEmail,
                    name: p.name || '제목 없음',
                    description: p.description || '',
                    spreadsheet_id: p.spreadsheetId || '',
                    spreadsheet_url: p.spreadsheetUrl || '',
                    gas_project_id: p.gasProjectId || '',
                    script_id: p.scriptId || '',
                    script_url: p.scriptUrl || '',
                    script_code: p.scriptCode || '',
                    manifest: p.manifest || '',
                    summary: p.summary || '',
                    features: JSON.stringify(p.features || []),
                    triggers: JSON.stringify(p.triggers || []),
                    prompt: p.prompt || '',
                    status: p.status || 'ACTIVE',
                    created_at: p.created_at || new Date().toISOString(),
                    updated_at: p.updated_at || new Date().toISOString(),
                    deleted_at: p.deleted_at || null,
                  },
                ]).catch((err) => console.warn(`Migration insert project failed for ${p.id}:`, err.message));
              }
            }
          }
        } catch (parseErr: any) {
          console.warn(`Failed to parse legacy projects for key: ${key}`, parseErr.message);
        }
      }

      // 스케줄 마이그레이션
      if (key.startsWith('sheetbot_schedules_')) {
        const userEmail = key.replace('sheetbot_schedules_', '');
        try {
          const legacySchedules: any[] = JSON.parse(valStr);
          if (Array.isArray(legacySchedules) && legacySchedules.length > 0) {
            for (const s of legacySchedules) {
              const existCheck = await queryTable('sheetbot_schedules', {
                filters: { id: s.id },
                limit: 1,
              }).catch(() => ({ rows: [] }));

              if (!existCheck.rows || existCheck.rows.length === 0) {
                await insertRows('sheetbot_schedules', [
                  {
                    id: s.id,
                    user_email: s.userEmail || userEmail,
                    project_id: s.projectId || '',
                    project_name: s.projectName || '',
                    spreadsheet_id: s.spreadsheetId || '',
                    spreadsheet_url: s.spreadsheetUrl || '',
                    name: s.name || '',
                    description: s.description || '',
                    function_name: s.functionName || '',
                    trigger_type: s.triggerType || 'TIME_DRIVEN',
                    time_frequency: s.timeFrequency || 'DAILY',
                    interval_value: s.intervalValue ?? 1,
                    at_hour: s.atHour ?? 9,
                    week_day: s.weekDay || 'MONDAY',
                    event_type: s.eventType || 'ON_EDIT',
                    status: s.status || 'ACTIVE',
                    last_run_at: s.lastRunAt || '',
                    last_status: s.lastStatus || 'PENDING',
                    last_run_message: s.lastRunMessage || '',
                    created_at: s.created_at || new Date().toISOString(),
                    updated_at: s.updated_at || new Date().toISOString(),
                    deleted_at: s.deleted_at || null,
                  },
                ]).catch((err) => console.warn(`Migration insert schedule failed for ${s.id}:`, err.message));
              }
            }
          }
        } catch (parseErr: any) {
          console.warn(`Failed to parse legacy schedules for key: ${key}`, parseErr.message);
        }
      }
    }
  } catch (err: any) {
    console.warn('[Setup-DB] Legacy data migration note:', err.message);
  }
}

/**
 * 전역 데이터베이스 초기화 및 테이블 무결성 확인
 */
export async function setupDatabase(force = false): Promise<void> {
  if (isDbInitialized && !force) return;
  if (dbInitPromise && !force) return dbInitPromise;

  dbInitPromise = (async () => {
    try {
      // ⚡ [초고속 스킵 가드]: 메인 테이블이 이미 존재하면 무거운 22개 테이블 검사 및 마이그레이션을 즉시 건너뜀 (콜드 스타트 30초 -> 0.01초 단축)
      if (!force) {
        try {
          const timeoutPromise = new Promise<any>((resolve) =>
            setTimeout(() => resolve({ rows: [] }), 2000)
          );
          const checkPromise = queryTable('sheetbot_projects', { limit: 1 }).catch(() => ({ rows: [] }));
          const quickCheck = await Promise.race([checkPromise, timeoutPromise]);
          if (quickCheck && Array.isArray(quickCheck.rows)) {
            try {
              await executeSQL('ALTER TABLE sheetbot_users ADD COLUMN business_name TEXT;');
            } catch {}
            try {
              await executeSQL('ALTER TABLE sheetbot_users ADD COLUMN phone TEXT;');
            } catch {}
            try {
              await executeSQL('ALTER TABLE sheetbot_users ADD COLUMN estimate_image_url TEXT;');
            } catch {}
            try {
              await executeSQL('ALTER TABLE sheetbot_users ADD COLUMN naver_blog_id TEXT;');
            } catch {}
            try {
              await executeSQL('ALTER TABLE sheetbot_users ADD COLUMN instagram_id TEXT;');
            } catch {}
            try {
              await executeSQL('ALTER TABLE sheetbot_users ADD COLUMN is_vip INTEGER DEFAULT 0;');
            } catch {}
            try {
              await executeSQL('ALTER TABLE sheetbot_users ADD COLUMN vip_expires_at TEXT;');
            } catch {}
            try {
              await executeSQL('ALTER TABLE sheetbot_users ADD COLUMN vip_note TEXT;');
            } catch {}
            try {
              await executeSQL('ALTER TABLE sheetbot_blog_posts ADD COLUMN naver_blog_id TEXT;');
            } catch {}
            try {
              await executeSQL('ALTER TABLE sheetbot_blog_posts ADD COLUMN naver_blog_url TEXT;');
            } catch {}
            try {
              await executeSQL('ALTER TABLE sheetbot_instagram_posts ADD COLUMN instagram_id TEXT;');
            } catch {}
            isDbInitialized = true;
            return;
          }
        } catch {
          // 아직 테이블이 없으면 아래 전체 초기화 파이프라인 진행
        }
      }

      // 1. sheetbot_projects 테이블 생성
      await safeCreateTable(
      'SheetBot 프로젝트 대장',
      [
        { name: 'id', type: 'TEXT', notNull: true, primaryKey: true },
        { name: 'user_email', type: 'TEXT', notNull: true },
        { name: 'name', type: 'TEXT', notNull: true },
        { name: 'description', type: 'TEXT' },
        { name: 'spreadsheet_id', type: 'TEXT' },
        { name: 'spreadsheet_url', type: 'TEXT' },
        { name: 'gas_project_id', type: 'TEXT' },
        { name: 'script_id', type: 'TEXT' },
        { name: 'script_url', type: 'TEXT' },
        { name: 'script_code', type: 'TEXT' },
        { name: 'manifest', type: 'TEXT' },
        { name: 'summary', type: 'TEXT' },
        { name: 'features', type: 'TEXT' },
        { name: 'triggers', type: 'TEXT' },
        { name: 'prompt', type: 'TEXT' },
        { name: 'webapp_url', type: 'TEXT' },
        { name: 'bridge_token', type: 'TEXT' },
        { name: 'status', type: 'TEXT' },
        { name: 'created_at', type: 'TEXT' },
      ],
      { tableName: 'sheetbot_projects' }
    );

    // sheetbot_projects 테이블에 bridge_token 컬럼 마이그레이션 보장
    try {
      await executeSQL(`ALTER TABLE sheetbot_projects ADD COLUMN bridge_token TEXT;`);
    } catch {}

    await safeCreateTable(
      'SheetBot 브릿지 토큰 매핑 대장',
      [
        { name: 'token', type: 'TEXT', notNull: true },
        { name: 'project_id', type: 'TEXT', notNull: true },
        { name: 'user_email', type: 'TEXT' },
        { name: 'created_at', type: 'TEXT' },
      ],
      { tableName: 'sheetbot_bridge_tokens' }
    );

    // 2. sheetbot_schedules 테이블 생성
    await safeCreateTable(
      'SheetBot 스케줄 및 트리거 대장',
      [
        { name: 'id', type: 'TEXT', notNull: true, primaryKey: true },
        { name: 'user_email', type: 'TEXT', notNull: true },
        { name: 'project_id', type: 'TEXT', notNull: true },
        { name: 'project_name', type: 'TEXT' },
        { name: 'spreadsheet_id', type: 'TEXT' },
        { name: 'spreadsheet_url', type: 'TEXT' },
        { name: 'name', type: 'TEXT', notNull: true },
        { name: 'description', type: 'TEXT' },
        { name: 'function_name', type: 'TEXT', notNull: true },
        { name: 'trigger_type', type: 'TEXT', notNull: true },
        { name: 'time_frequency', type: 'TEXT' },
        { name: 'interval_value', type: 'INTEGER' },
        { name: 'at_hour', type: 'INTEGER' },
        { name: 'week_day', type: 'TEXT' },
        { name: 'event_type', type: 'TEXT' },
        { name: 'status', type: 'TEXT' },
        { name: 'last_run_at', type: 'TEXT' },
        { name: 'last_status', type: 'TEXT' },
        { name: 'last_run_message', type: 'TEXT' },
        { name: 'created_at', type: 'TEXT' },
      ],
      { tableName: 'sheetbot_schedules' }
    );

    // 3. sheetbot_ai_usage_logs 테이블 생성 (AI API 사용료 관제용)
    await safeCreateTable(
      'SheetBot AI 토큰 및 사용료 감사 대장',
      [
        { name: 'id', type: 'TEXT', notNull: true, primaryKey: true },
        { name: 'user_email', type: 'TEXT', notNull: true },
        { name: 'user_name', type: 'TEXT' },
        { name: 'caller', type: 'TEXT', notNull: true },
        { name: 'purpose', type: 'TEXT' },
        { name: 'model', type: 'TEXT' },
        { name: 'prompt_tokens', type: 'INTEGER' },
        { name: 'completion_tokens', type: 'INTEGER' },
        { name: 'total_tokens', type: 'INTEGER' },
        { name: 'estimated_cost_usd', type: 'REAL' },
        { name: 'estimated_cost_krw', type: 'REAL' },
        { name: 'prompt_preview', type: 'TEXT' },
        { name: 'created_at', type: 'TEXT' },
      ],
      { tableName: 'sheetbot_ai_usage_logs' }
    );

    // 4. sheetbot_settings 테이블 생성 (시스템 및 AI 모델 설정 저장용)
    await safeCreateTable(
      'SheetBot 시스템 및 AI 모델 설정 대장',
      [
        { name: 'id', type: 'TEXT', notNull: true, primaryKey: true },
        { name: 'key', type: 'TEXT', notNull: true },
        { name: 'value', type: 'TEXT', notNull: true },
        { name: 'description', type: 'TEXT' },
        { name: 'created_at', type: 'TEXT' },
      ],
      { tableName: 'sheetbot_settings' }
    );

    // 5. sheetbot_user_wallets 테이블 생성 (회원 토큰 지갑 및 잔액 관리)
    await safeCreateTable(
      'SheetBot 회원 토큰 지갑 대장',
      [
        { name: 'id', type: 'TEXT', notNull: true, primaryKey: true },
        { name: 'user_email', type: 'TEXT', notNull: true },
        { name: 'balance_tokens', type: 'INTEGER', notNull: true },
        { name: 'total_purchased_tokens', type: 'INTEGER' },
        { name: 'total_used_tokens', type: 'INTEGER' },
        { name: 'tier', type: 'TEXT' }, // 'FREE', 'PRO', 'ENTERPRISE'
        { name: 'created_at', type: 'TEXT' },
      ],
      { tableName: 'sheetbot_user_wallets' }
    );

    // 6. sheetbot_payment_orders 테이블 생성 (토큰 결제 및 충전 대장)
    await safeCreateTable(
      'SheetBot 토큰 결제 및 충전 주문 대장',
      [
        { name: 'id', type: 'TEXT', notNull: true, primaryKey: true },
        { name: 'order_id', type: 'TEXT', notNull: true },
        { name: 'user_email', type: 'TEXT', notNull: true },
        { name: 'package_name', type: 'TEXT', notNull: true },
        { name: 'amount_krw', type: 'INTEGER', notNull: true },
        { name: 'tokens_credited', type: 'INTEGER', notNull: true },
        { name: 'pg_provider', type: 'TEXT' },
        { name: 'payment_method', type: 'TEXT' },
        { name: 'status', type: 'TEXT' }, // 'PAID', 'PENDING', 'CANCELLED'
        { name: 'created_at', type: 'TEXT' },
      ],
      { tableName: 'sheetbot_payment_orders' }
    );

    // 6-1. sheetbot_deposit_requests 테이블 생성 (다이렉트 송금 입금 대기 세션 대장)
    await safeCreateTable(
      'SheetBot 다이렉트 송금 입금 대기 대장',
      [
        { name: 'id', type: 'TEXT', notNull: true, primaryKey: true },
        { name: 'deposit_code', type: 'TEXT', notNull: true }, // 예: '홍길동429' 또는 'C670'
        { name: 'depositor_name', type: 'TEXT' }, // 실제 송금자 성명 (예: '홍길동')
        { name: 'user_email', type: 'TEXT', notNull: true },
        { name: 'user_name', type: 'TEXT' },
        { name: 'package_id', type: 'TEXT', notNull: true },
        { name: 'package_name', type: 'TEXT', notNull: true },
        { name: 'original_amount_krw', type: 'INTEGER' }, // 정가 (예: 5,000)
        { name: 'discount_krw', type: 'INTEGER' }, // 1원 단위 난수 할인액 (예: 13)
        { name: 'amount_krw', type: 'INTEGER', notNull: true }, // 실제 입금할 고유 금액 (예: 4,987)
        { name: 'tokens_to_credit', type: 'INTEGER', notNull: true },
        { name: 'bank_name', type: 'TEXT' },
        { name: 'account_number', type: 'TEXT' },
        { name: 'account_holder', type: 'TEXT' },
        { name: 'phone_number', type: 'TEXT' }, // 영수증 문자 수신 휴대폰 번호
        { name: 'receipt_sent', type: 'INTEGER' }, // 영수증 문자 발송 완료 여부 (0: 미발송, 1: 발송완료)
        { name: 'receipt_sent_at', type: 'TEXT' }, // 영수증 문자 발송 완료 일시
        { name: 'status', type: 'TEXT', notNull: true }, // 'PENDING', 'COMPLETED', 'EXPIRED', 'ON_HOLD', 'COLLISION_HOLD', 'DELAYED_MATCH'
        { name: 'actual_amount_krw', type: 'INTEGER' }, // 실제 입금된 금액 (금액 불일치 시)
        { name: 'hold_reason', type: 'TEXT' }, // 입금 보류 사유
        { name: 'tx_hash', type: 'TEXT' }, // 중복 입금 방지용 고유 거래 해시
        { name: 'expires_at', type: 'TEXT' },
        { name: 'completed_at', type: 'TEXT' },
        { name: 'created_at', type: 'TEXT' },
      ],
      { tableName: 'sheetbot_deposit_requests' }
    );

    try {
      await executeSQL(`ALTER TABLE sheetbot_deposit_requests ADD COLUMN actual_amount_krw INTEGER;`);
    } catch {}
    try {
      await executeSQL(`ALTER TABLE sheetbot_deposit_requests ADD COLUMN hold_reason TEXT;`);
    } catch {}
    try {
      await executeSQL(`ALTER TABLE sheetbot_deposit_requests ADD COLUMN tx_hash TEXT;`);
    } catch {}

    // 7. sheetbot_tax_invoices 테이블 생성 (세금계산서 및 현금영수증 발행 요청 대장)
    await safeCreateTable(
      'SheetBot 세금계산서 및 현금영수증 신청 대장',
      [
        { name: 'id', type: 'TEXT', notNull: true, primaryKey: true },
        { name: 'order_id', type: 'TEXT', notNull: true },
        { name: 'user_email', type: 'TEXT', notNull: true },
        { name: 'type', type: 'TEXT', notNull: true }, // 'TAX_INVOICE'(세금계산서), 'CASH_RECEIPT'(현금영수증)
        { name: 'company_name', type: 'TEXT' },
        { name: 'biz_number', type: 'TEXT', notNull: true },
        { name: 'ceo_name', type: 'TEXT' },
        { name: 'manager_email', type: 'TEXT', notNull: true },
        { name: 'amount_krw', type: 'INTEGER', notNull: true },
        { name: 'status', type: 'TEXT' }, // 'REQUESTED', 'ISSUED', 'REJECTED'
        { name: 'created_at', type: 'TEXT' },
      ],
      { tableName: 'sheetbot_tax_invoices' }
    );

    // 8. sheetbot_inquiries 테이블 생성 (1:1 고객 문의 접수 대장)
    await safeCreateTable(
      'SheetBot 고객 문의 대장',
      [
        { name: 'id', type: 'TEXT', notNull: true, primaryKey: true },
        { name: 'user_email', type: 'TEXT', notNull: true },
        { name: 'user_name', type: 'TEXT' },
        { name: 'category', type: 'TEXT', notNull: true }, // 'GAS_ERROR', 'PAYMENT', 'PROPOSAL', 'OTHER'
        { name: 'title', type: 'TEXT', notNull: true },
        { name: 'content', type: 'TEXT', notNull: true },
        { name: 'status', type: 'TEXT' }, // 'PENDING', 'ANSWERED'
        { name: 'answer', type: 'TEXT' },
        { name: 'ai_draft', type: 'TEXT' }, // AI가 사전 작성한 추천 답변 초안
        { name: 'ai_score', type: 'TEXT' }, // AI 리드 스코어링 (Tier S/A/B, 수주확률, 예상견적)
        { name: 'ai_company_analysis', type: 'TEXT' }, // AI 기업 분석 및 정부지원금 매칭 요약
        { name: 'answered_at', type: 'TEXT' },
        { name: 'created_at', type: 'TEXT' },
      ],
      { tableName: 'sheetbot_inquiries' }
    );

    try {
      await executeSQL(`ALTER TABLE sheetbot_inquiries ADD COLUMN ai_draft TEXT;`);
    } catch {}
    try {
      await executeSQL(`ALTER TABLE sheetbot_inquiries ADD COLUMN ai_score TEXT;`);
    } catch {}
    try {
      await executeSQL(`ALTER TABLE sheetbot_inquiries ADD COLUMN ai_company_analysis TEXT;`);
    } catch {}

    // 9. sheetbot_reviews 테이블 생성 (사용 후기 및 평점 대장)
    await safeCreateTable(
      'SheetBot 사용 후기 대장',
      [
        { name: 'id', type: 'TEXT', notNull: true, primaryKey: true },
        { name: 'user_email', type: 'TEXT', notNull: true },
        { name: 'user_name', type: 'TEXT' },
        { name: 'rating', type: 'INTEGER', notNull: true }, // 1 ~ 5
        { name: 'title', type: 'TEXT', notNull: true },
        { name: 'content', type: 'TEXT', notNull: true },
        { name: 'use_case', type: 'TEXT' }, // 예: '일일 마감 자동화', '이메일 웹훅 알림'
        { name: 'image_url', type: 'TEXT' }, // 후기 첨부 사진 (Data URL 또는 이미지 URL)
        { name: 'created_at', type: 'TEXT' },
      ],
      { tableName: 'sheetbot_reviews' }
    );

    // 10. sheetbot_faqs 테이블 생성 (FAQ 관리 대장)
    await safeCreateTable(
      'SheetBot FAQ 관리 대장',
      [
        { name: 'id', type: 'TEXT', notNull: true, primaryKey: true },
        { name: 'category', type: 'TEXT', notNull: true }, // '시작하기', '토큰/결제', 'Apps Script/기능', '보안/계정'
        { name: 'question', type: 'TEXT', notNull: true },
        { name: 'answer', type: 'TEXT', notNull: true },
        { name: 'sort_order', type: 'INTEGER' },
        { name: 'created_at', type: 'TEXT' },
      ],
      { tableName: 'sheetbot_faqs' }
    );

    // 11. sheetbot_users 테이블 생성 (회원 마스터 및 상태 관리 대장)
    await safeCreateTable(
      'SheetBot 회원 마스터 대장',
      [
        { name: 'id', type: 'TEXT', notNull: true, primaryKey: true },
        { name: 'email', type: 'TEXT', notNull: true },
        { name: 'name', type: 'TEXT' },
        { name: 'role', type: 'TEXT' }, // 'USER', 'ADMIN'
        { name: 'business_name', type: 'TEXT' }, // 상호명 / 업체명 / 브랜드명
        { name: 'phone', type: 'TEXT' }, // 대표 연락처
        { name: 'quote_image_url', type: 'TEXT' }, // 주문 웹앱 대표 썸네일/로고 이미지 URL
        { name: 'estimate_image_url', type: 'TEXT' }, // 간편 견적서 발행 웹앱 대표 썸네일/로고 이미지 URL
        { name: 'status', type: 'TEXT' }, // 'ACTIVE', 'SUSPENDED'
        { name: 'tier', type: 'TEXT' }, // 'FREE', 'PRO', 'ENTERPRISE'
        { name: 'is_vip', type: 'INTEGER' }, // 0 | 1 (요금제 독립 CEO·경영진 VIP 전용 권한)
        { name: 'vip_expires_at', type: 'TEXT' },
        { name: 'vip_note', type: 'TEXT' },
        { name: 'note', type: 'TEXT' },
        { name: 'created_at', type: 'TEXT' },
        { name: 'last_login_at', type: 'TEXT' },
        { name: 'visitor_session_id', type: 'TEXT' },
      ],
      { tableName: 'sheetbot_users' }
    );

    // sheetbot_users에 visitor_session_id, business_name, phone, quote_image_url, estimate_image_url 컬럼 마이그레이션 보장
    try {
      await executeSQL(`ALTER TABLE sheetbot_users ADD COLUMN visitor_session_id TEXT;`);
    } catch {}
    try {
      await executeSQL(`ALTER TABLE sheetbot_users ADD COLUMN business_name TEXT;`);
    } catch {}
    try {
      await executeSQL(`ALTER TABLE sheetbot_users ADD COLUMN phone TEXT;`);
    } catch {}
    try {
      await executeSQL(`ALTER TABLE sheetbot_users ADD COLUMN quote_image_url TEXT;`);
    } catch {}
    try {
      await executeSQL(`ALTER TABLE sheetbot_users ADD COLUMN estimate_image_url TEXT;`);
    } catch {}
    try {
      await executeSQL(`ALTER TABLE sheetbot_users ADD COLUMN naver_blog_id TEXT;`);
    } catch {}
    try {
      await executeSQL(`ALTER TABLE sheetbot_users ADD COLUMN instagram_id TEXT;`);
    } catch {}
    try {
      await executeSQL(`ALTER TABLE sheetbot_users ADD COLUMN is_vip INTEGER DEFAULT 0;`);
    } catch {}
    try {
      await executeSQL(`ALTER TABLE sheetbot_users ADD COLUMN vip_expires_at TEXT;`);
    } catch {}
    try {
      await executeSQL(`ALTER TABLE sheetbot_users ADD COLUMN vip_note TEXT;`);
    } catch {}

    // 12. sheetbot_dispatch_logs 테이블 생성 (알림 발송 이력 대장)
    await safeCreateTable(
      'SheetBot 알림 발송 이력 대장',
      [
        { name: 'id', type: 'TEXT', notNull: true, primaryKey: true },
        { name: 'channel', type: 'TEXT', notNull: true }, // 'SMS', 'EMAIL'
        { name: 'event_type', type: 'TEXT', notNull: true }, // 'inquiry', 'tax_invoice', 'payment', 'test', 'other'
        { name: 'rule_name', type: 'TEXT' }, // 적용된 스마트 규칙명 또는 기본 알림
        { name: 'recipient', type: 'TEXT', notNull: true }, // 전화번호 또는 이메일
        { name: 'recipient_type', type: 'TEXT' }, // 'ADMIN', 'CUSTOMER'
        { name: 'title', type: 'TEXT' },
        { name: 'content', type: 'TEXT' },
        { name: 'status', type: 'TEXT', notNull: true }, // 'SUCCESS', 'FAILED'
        { name: 'error_message', type: 'TEXT' },
        { name: 'created_at', type: 'TEXT' },
      ],
      { tableName: 'sheetbot_dispatch_logs' }
    );

    // 13. sheetbot_easybot_chats 테이블 생성 (시트봇 AI 대화 영구 보관 대장)
    await safeCreateTable(
      'SheetBot AI 대화 이력 대장',
      [
        { name: 'id', type: 'TEXT', notNull: true, primaryKey: true },
        { name: 'user_email', type: 'TEXT', notNull: true },
        { name: 'role', type: 'TEXT', notNull: true }, // 'user', 'bot'
        { name: 'message', type: 'TEXT', notNull: true },
        { name: 'action_chips', type: 'TEXT' }, // 버튼 칩 목록 (JSON 문자열)
        { name: 'created_at', type: 'TEXT' },
      ],
      { tableName: 'sheetbot_easybot_chats' }
    );

    // sheetbot_easybot_chats 테이블에 action_chips 컬럼 마이그레이션 보장
    try {
      await executeSQL(`ALTER TABLE sheetbot_easybot_chats ADD COLUMN action_chips TEXT;`);
    } catch {}

    // 14. sheetbot_user_devices 테이블 생성 (회원 전용 구글메시지 디바이스 대장)
    await safeCreateTable(
      'SheetBot 회원 SMS 디바이스 대장',
      [
        { name: 'id', type: 'TEXT', notNull: true, primaryKey: true },
        { name: 'user_email', type: 'TEXT', notNull: true },
        { name: 'label', type: 'TEXT', notNull: true },
        { name: 'phone_number', type: 'TEXT' },
        { name: 'device_id', type: 'TEXT' },
        { name: 'pairing_mode', type: 'TEXT' }, // 'qr' | 'google_account'
        { name: 'google_profile_name', type: 'TEXT' },
        { name: 'status', type: 'TEXT' }, // 'CONNECTED' | 'DISCONNECTED' | 'PAIRING'
        { name: 'last_connected_at', type: 'TEXT' },
        { name: 'created_at', type: 'TEXT' },
      ],
      { tableName: 'sheetbot_user_devices' }
    );

    // 15. sheetbot_user_smart_rules 테이블 생성 (회원 자연어 스마트 발송 규칙 대장)
    await safeCreateTable(
      'SheetBot 회원 자연어 알림 규칙 대장',
      [
        { name: 'id', type: 'TEXT', notNull: true, primaryKey: true },
        { name: 'user_email', type: 'TEXT', notNull: true },
        { name: 'project_id', type: 'TEXT' }, // 'all' 또는 특정 sheetbot_projects id
        { name: 'name', type: 'TEXT', notNull: true },
        { name: 'prompt', type: 'TEXT', notNull: true },
        { name: 'trigger_event', type: 'TEXT' }, // 'sheet_edit', 'row_added', 'status_change', 'daily_summary', 'custom'
        { name: 'target_recipient', type: 'TEXT' }, // 'self', 'column_phone', 'custom_number'
        { name: 'recipient_column', type: 'TEXT' }, // 예: '연락처', '고객전화'
        { name: 'custom_phone', type: 'TEXT' },
        { name: 'message_template', type: 'TEXT' },
        { name: 'is_active', type: 'INTEGER' }, // 1: 활성, 0: 비활성
        { name: 'created_at', type: 'TEXT' },
      ],
      { tableName: 'sheetbot_user_smart_rules' }
    );

    // 16. sheetbot_user_dispatch_logs 테이블 생성 (회원 알림 발송 이력 대장)
    await safeCreateTable(
      'SheetBot 회원 알림 발송 이력 대장',
      [
        { name: 'id', type: 'TEXT', notNull: true, primaryKey: true },
        { name: 'user_email', type: 'TEXT', notNull: true },
        { name: 'rule_id', type: 'TEXT' },
        { name: 'rule_name', type: 'TEXT' },
        { name: 'device_id', type: 'TEXT' },
        { name: 'recipient', type: 'TEXT', notNull: true },
        { name: 'content', type: 'TEXT' },
        { name: 'status', type: 'TEXT', notNull: true }, // 'SUCCESS', 'FAILED'
        { name: 'error_message', type: 'TEXT' },
        { name: 'created_at', type: 'TEXT' },
      ],
      { tableName: 'sheetbot_user_dispatch_logs' }
    );

    // 17. sheetbot_prompt_templates 테이블 생성 (추천 프롬프트 갤러리/템플릿 대장)
    await safeCreateTable(
      'SheetBot 추천 프롬프트 갤러리 대장',
      [
        { name: 'id', type: 'TEXT', notNull: true, primaryKey: true },
        { name: 'category', type: 'TEXT', notNull: true }, // 'WEBAPP', 'ORDER_INVENTORY', 'DATA_CLEAN', 'REPORT_STATS', 'AI_OCR'
        { name: 'category_name', type: 'TEXT', notNull: true },
        { name: 'title', type: 'TEXT', notNull: true },
        { name: 'description', type: 'TEXT' },
        { name: 'prompt_text', type: 'TEXT', notNull: true },
        { name: 'tags', type: 'TEXT' }, // JSON Array
        { name: 'icon', type: 'TEXT' },
        { name: 'is_featured', type: 'INTEGER' }, // 1: 대표, 0: 일반
        { name: 'created_at', type: 'TEXT' },
      ],
      { tableName: 'sheetbot_prompt_templates' }
    );

    // 18. sheetbot_project_feedback 테이블 생성 (사용자 만족도 평가 및 AI 자가 학습 대장)
    await safeCreateTable(
      'SheetBot 프로젝트 만족도 및 AI 자가 학습 대장',
      [
        { name: 'id', type: 'TEXT', notNull: true, primaryKey: true },
        { name: 'project_id', type: 'TEXT', notNull: true },
        { name: 'project_name', type: 'TEXT' },
        { name: 'user_email', type: 'TEXT', notNull: true },
        { name: 'rating', type: 'INTEGER', notNull: true }, // 1 ~ 5
        { name: 'satisfaction_type', type: 'TEXT' }, // 'EXCELLENT', 'GOOD', 'NEEDS_IMPROVEMENT', 'CRITICAL_ISSUE'
        { name: 'tags', type: 'TEXT' }, // JSON Array
        { name: 'comment', type: 'TEXT' },
        { name: 'script_code_snapshot', type: 'TEXT' },
        { name: 'ai_learned', type: 'INTEGER' }, // 1: 학습 반영됨
        { name: 'created_at', type: 'TEXT' },
      ],
      { tableName: 'sheetbot_project_feedback' }
    );

    // 19. sheetbot_user_api_keys 테이블 생성 (사용자 개인 API 키 및 에이전트 인증 대장)
    await safeCreateTable(
      'SheetBot 사용자 개인 API 키 대장',
      [
        { name: 'id', type: 'TEXT', notNull: true, primaryKey: true },
        { name: 'user_email', type: 'TEXT', notNull: true },
        { name: 'api_key', type: 'TEXT', notNull: true },
        { name: 'name', type: 'TEXT' }, // 키 식별 이름 (예: 'Default Agent Key')
        { name: 'status', type: 'TEXT', notNull: true }, // 'ACTIVE', 'REVOKED'
        { name: 'last_used_at', type: 'TEXT' },
        { name: 'created_at', type: 'TEXT' },
        { name: 'visitor_session_id', type: 'TEXT' },
      ],
      { tableName: 'sheetbot_user_api_keys' }
    );

    // sheetbot_user_api_keys에 visitor_session_id 컬럼 마이그레이션 보장
    try {
      await executeSQL(`ALTER TABLE sheetbot_user_api_keys ADD COLUMN visitor_session_id TEXT;`);
    } catch {}

    // 20. sheetbot_enterprise_inquiries 테이블 생성 (기업 맞춤 AX 및 경량 ERP 문의 대장)
    await safeCreateTable(
      'SheetBot 기업 맞춤 AX 문의 대장',
      [
        { name: 'id', type: 'TEXT', notNull: true, primaryKey: true },
        { name: 'company_name', type: 'TEXT', notNull: true },
        { name: 'contact_name', type: 'TEXT', notNull: true },
        { name: 'contact_position', type: 'TEXT' },
        { name: 'phone', type: 'TEXT', notNull: true },
        { name: 'email', type: 'TEXT', notNull: true },
        { name: 'industry', type: 'TEXT' },
        { name: 'target_areas', type: 'TEXT' },
        { name: 'use_voucher', type: 'TEXT' },
        { name: 'biz_number', type: 'TEXT' }, // 사업자등록번호 (선택)
        { name: 'website_url', type: 'TEXT' }, // 회사 웹사이트 / 쇼핑몰 URL (선택)
        { name: 'candidate_profiles', type: 'TEXT' }, // 동명/유사 공공데이터 기업 후보군 JSON
        { name: 'content', type: 'TEXT' },
        { name: 'status', type: 'TEXT' }, // 'PENDING', 'CONTACTED', 'PROPOSED', 'CLOSED', 'ANSWERED'
        { name: 'answer', type: 'TEXT' }, // 관리자 상담 메모 및 회신 기록
        { name: 'ai_draft', type: 'TEXT' }, // AI가 사전 작성한 기업 맞춤 AX 상담/견적 초안
        { name: 'ai_score', type: 'TEXT' }, // AI 리드 스코어링 (Tier S/A/B, 수주확률, 예상견적)
        { name: 'ai_company_analysis', type: 'TEXT' }, // AI 기업 배경 및 정부지원사업 매칭 요약
        { name: 'created_at', type: 'TEXT' },
      ],
      { tableName: 'sheetbot_enterprise_inquiries' }
    );

    try {
      await executeSQL(`ALTER TABLE sheetbot_enterprise_inquiries ADD COLUMN answer TEXT;`);
    } catch {}
    try {
      await executeSQL(`ALTER TABLE sheetbot_enterprise_inquiries ADD COLUMN ai_draft TEXT;`);
    } catch {}
    try {
      await executeSQL(`ALTER TABLE sheetbot_enterprise_inquiries ADD COLUMN ai_score TEXT;`);
    } catch {}
    try {
      await executeSQL(`ALTER TABLE sheetbot_enterprise_inquiries ADD COLUMN ai_company_analysis TEXT;`);
    } catch {}
    try {
      await executeSQL(`ALTER TABLE sheetbot_enterprise_inquiries ADD COLUMN biz_number TEXT;`);
    } catch {}
    try {
      await executeSQL(`ALTER TABLE sheetbot_enterprise_inquiries ADD COLUMN website_url TEXT;`);
    } catch {}
    try {
      await executeSQL(`ALTER TABLE sheetbot_enterprise_inquiries ADD COLUMN candidate_profiles TEXT;`);
    } catch {}

    // 21. sheetbot_referrals 테이블 생성 (친구/동료 초대 양방향 1만 토큰 보상 대장)
    await safeCreateTable(
      'SheetBot 추천인 및 친구 초대 보상 대장',
      [
        { name: 'id', type: 'INTEGER', notNull: true, primaryKey: true },
        { name: 'uuid', type: 'TEXT' },
        { name: 'inviter_email', type: 'TEXT', notNull: true },
        { name: 'inviter_code', type: 'TEXT' },
        { name: 'invitee_email', type: 'TEXT', notNull: true },
        { name: 'reward_tokens', type: 'INTEGER', notNull: true },
        { name: 'device_id', type: 'TEXT' },
        { name: 'ip_address', type: 'TEXT' },
        { name: 'channel', type: 'TEXT' }, // 'MOBILE_AGENT' | 'SHEET_COPILOT' | 'WEB_INVITE'
        { name: 'status', type: 'TEXT' }, // 'COMPLETED'
        { name: 'created_at', type: 'TEXT' },
      ],
      { tableName: 'sheetbot_referrals' }
    );

    // 22. sheetbot_user_sheet_bindings 테이블 생성 (회원별 시트 고유 ID 영구 바인딩 대장)
    await safeCreateTable(
      'SheetBot 회원별 시트 고유 ID 바인딩 대장',
      [
        { name: 'id', type: 'TEXT', notNull: true, primaryKey: true },
        { name: 'user_email', type: 'TEXT', notNull: true },
        { name: 'sheet_type', type: 'TEXT', notNull: true }, // 'SMS' | 'KAKAO' | 'MISSED_CALL' | 'RECORDING' | 'FILE_UPLOAD' | 'LINK_BOOKMARK' | 'QUOTE'
        { name: 'spreadsheet_id', type: 'TEXT', notNull: true },
        { name: 'spreadsheet_url', type: 'TEXT' },
        { name: 'sheet_title', type: 'TEXT' },
        { name: 'folder_id', type: 'TEXT' },
        { name: 'updated_at', type: 'TEXT' },
        { name: 'created_at', type: 'TEXT' },
      ],
      { tableName: 'sheetbot_user_sheet_bindings' }
    );

    // 23. sheetbot_quotes 테이블 생성 (AI 견적서 발급 관리 대장)
    await safeCreateTable(
      'SheetBot AI 견적서 발급 관리 대장',
      [
        { name: 'id', type: 'TEXT', notNull: true, primaryKey: true }, // quote_id (예: q_xxxx)
        { name: 'user_email', type: 'TEXT', notNull: true },
        { name: 'customer_name', type: 'TEXT' },
        { name: 'customer_phone', type: 'TEXT' },
        { name: 'customer_address', type: 'TEXT' }, // 서비스/배송 주소
        { name: 'preferred_date', type: 'TEXT' }, // 희망 방문/시공 일시
        { name: 'notes', type: 'TEXT' }, // 고객 요청사항 메모
        { name: 'source', type: 'TEXT' }, // 'SELF_ORDER', 'SMS_INQUIRY', 'DIRECT'
        { name: 'inquiry_text', type: 'TEXT' }, // 고객의 원본 문의 텍스트
        { name: 'items_json', type: 'TEXT' }, // [{ category, name, spec, unitPrice, quantity, amount }]
        { name: 'supply_amount', type: 'INTEGER' }, // 공급가액
        { name: 'vat_amount', type: 'INTEGER' }, // 부가세 (10%)
        { name: 'total_amount', type: 'INTEGER' }, // 총 합계
        { name: 'status', type: 'TEXT' }, // 'DRAFT', 'SENT', 'VIEWED', 'ACCEPTED', 'ORDERED'
        { name: 'spreadsheet_id', type: 'TEXT' }, // 연동된 구글 시트 ID
        { name: 'viewed_at', type: 'TEXT' }, // 고객 열람 일시
        { name: 'created_at', type: 'TEXT' },
      ],
      { tableName: 'sheetbot_quotes' }
    );

    // 24. sheetbot_ai_batch_jobs 테이블 생성 (Gemini Batch 비동기 수거 및 50% 반값 절감 대장)
    await safeCreateTable(
      'SheetBot AI 배치 비동기 수거 대장',
      [
        { name: 'id', type: 'TEXT', notNull: true, primaryKey: true },
        { name: 'job_name', type: 'TEXT', notNull: true },
        { name: 'job_type', type: 'TEXT' }, // 'RECORDING' | 'LINK_BOOKMARK'
        { name: 'user_email', type: 'TEXT', notNull: true },
        { name: 'file_name', type: 'TEXT' },
        { name: 'spreadsheet_id', type: 'TEXT' },
        { name: 'row_index', type: 'INTEGER' },
        { name: 'model', type: 'TEXT' },
        { name: 'status', type: 'TEXT', notNull: true },
        { name: 'error_message', type: 'TEXT' },
        { name: 'completed_at', type: 'TEXT' },
        { name: 'created_at', type: 'TEXT' },
      ],
      { tableName: 'sheetbot_ai_batch_jobs' }
    );

    // 25. sheetbot_law_advisories 테이블 생성 (법률·계약 자문 및 심층 보고서 관리 대장)
    await safeCreateTable(
      'SheetBot 법률·계약 자문 및 심층 보고서 대장',
      [
        { name: 'id', type: 'TEXT', notNull: true, primaryKey: true },
        { name: 'user_email', type: 'TEXT', notNull: true },
        { name: 'query', type: 'TEXT' },
        { name: 'file_name', type: 'TEXT' },
        { name: 'file_drive_url', type: 'TEXT' },
        { name: 'document_ocr_summary', type: 'TEXT' },
        { name: 'related_laws', type: 'TEXT' },
        { name: 'related_precedents', type: 'TEXT' },
        { name: 'executive_summary', type: 'TEXT' },
        { name: 'full_report_json', type: 'TEXT' },
        { name: 'status', type: 'TEXT' },
        { name: 'created_at', type: 'TEXT' },
      ],
      { tableName: 'sheetbot_law_advisories' }
    );

    // 26. sheetbot_blog_posts 테이블 생성 (AI 네이버 블로그 자동 포스팅 관리 대장)
    await safeCreateTable(
      'SheetBot 블로그 마케팅 대장',
      [
        { name: 'id', type: 'TEXT', notNull: true, primaryKey: true },
        { name: 'user_email', type: 'TEXT', notNull: true },
        { name: 'title', type: 'TEXT' },
        { name: 'topic', type: 'TEXT' },
        { name: 'keywords', type: 'TEXT' },
        { name: 'ref_urls_json', type: 'TEXT' },
        { name: 'image_drive_urls_json', type: 'TEXT' },
        { name: 'content_html', type: 'TEXT' },
        { name: 'summary', type: 'TEXT' },
        { name: 'naver_post_url', type: 'TEXT' },
        { name: 'naver_blog_id', type: 'TEXT' },
        { name: 'naver_blog_url', type: 'TEXT' },
        { name: 'char_count', type: 'INTEGER' },
        { name: 'image_count', type: 'INTEGER' },
        { name: 'status', type: 'TEXT' },
        { name: 'created_at', type: 'TEXT' },
      ],
      { tableName: 'sheetbot_blog_posts' }
    );

    try {
      await executeSQL(`ALTER TABLE sheetbot_blog_posts ADD COLUMN naver_blog_id TEXT;`);
    } catch {}
    try {
      await executeSQL(`ALTER TABLE sheetbot_blog_posts ADD COLUMN naver_blog_url TEXT;`);
    } catch {}

    // 27. sheetbot_instagram_posts 테이블 생성 (AI 인스타그램 피드 & 카드뉴스 관리 대장)
    await safeCreateTable(
      'SheetBot 인스타그램 마케팅 대장',
      [
        { name: 'id', type: 'TEXT', notNull: true, primaryKey: true },
        { name: 'user_email', type: 'TEXT', notNull: true },
        { name: 'topic', type: 'TEXT' },
        { name: 'keywords', type: 'TEXT' },
        { name: 'tone', type: 'TEXT' },
        { name: 'caption', type: 'TEXT' },
        { name: 'hashtags', type: 'TEXT' },
        { name: 'carousel_slides_json', type: 'TEXT' },
        { name: 'summary', type: 'TEXT' },
        { name: 'image_drive_urls_json', type: 'TEXT' },
        { name: 'drive_folder_url', type: 'TEXT' },
        { name: 'ref_urls_json', type: 'TEXT' },
        { name: 'image_count', type: 'INTEGER' },
        { name: 'report_url', type: 'TEXT' },
        { name: 'sheet_url', type: 'TEXT' },
        { name: 'instagram_post_url', type: 'TEXT' },
        { name: 'instagram_id', type: 'TEXT' },
        { name: 'status', type: 'TEXT' },
        { name: 'created_at', type: 'TEXT' },
      ],
      { tableName: 'sheetbot_instagram_posts' }
    );

    try {
      await executeSQL(`ALTER TABLE sheetbot_instagram_posts ADD COLUMN instagram_id TEXT;`);
    } catch {}

    // 28. sheetbot_sites 테이블 생성 (AI 모바일 홈페이지 및 랜딩페이지 관리 대장)
    await safeCreateTable(
      'SheetBot 모바일 홈페이지 관리 대장',
      [
        { name: 'id', type: 'INTEGER', notNull: true, primaryKey: true },
        { name: 'uuid', type: 'TEXT' },
        { name: 'user_email', type: 'TEXT', notNull: true },
        { name: 'site_slug', type: 'TEXT' },
        { name: 'title', type: 'TEXT', notNull: true },
        { name: 'category', type: 'TEXT' },
        { name: 'slogan', type: 'TEXT' },
        { name: 'description', type: 'TEXT' },
        { name: 'phone', type: 'TEXT' },
        { name: 'address', type: 'TEXT' },
        { name: 'business_hours', type: 'TEXT' },
        { name: 'banner_images_json', type: 'TEXT' },
        { name: 'menu_items_json', type: 'TEXT' },
        { name: 'notice', type: 'TEXT' },
        { name: 'social_links_json', type: 'TEXT' },
        { name: 'theme_color', type: 'TEXT' },
        { name: 'site_url', type: 'TEXT' },
        { name: 'sheet_url', type: 'TEXT' },
        { name: 'drive_folder_url', type: 'TEXT' },
        { name: 'status', type: 'TEXT' },
        { name: 'created_at', type: 'TEXT' },
      ],
      { tableName: 'sheetbot_sites' }
    );

    try {
      await executeSQL(`ALTER TABLE sheetbot_ai_batch_jobs ADD COLUMN job_type TEXT;`);
    } catch {}

    // 25. sheetbot_tasks 테이블 생성 (전사적 시트 데이터 기반 스마트 통합 할 일 허브)
    await safeCreateTable(
      'SheetBot 스마트 통합 할 일 허브',
      [
        { name: 'id', type: 'INTEGER', notNull: true, primaryKey: true },
        { name: 'uuid', type: 'TEXT' },
        { name: 'user_email', type: 'TEXT', notNull: true },
        { name: 'title', type: 'TEXT', notNull: true },
        { name: 'description', type: 'TEXT' },
        { name: 'source_type', type: 'TEXT', notNull: true }, // 'CALL_RECORDING' | 'MISSED_CALL' | 'ORDER_DELAY' | 'KAKAO' | 'SMS'
        { name: 'source_id', type: 'TEXT' },
        { name: 'contact_name', type: 'TEXT' },
        { name: 'contact_phone', type: 'TEXT' },
        { name: 'due_date', type: 'TEXT' },
        { name: 'priority', type: 'TEXT' }, // 'URGENT 🔴' | 'HIGH 🟡' | 'NORMAL ⚪'
        { name: 'status', type: 'TEXT', notNull: true }, // 'PENDING' | 'IN_PROGRESS' | 'DONE' | 'DISMISSED'
        { name: 'badge_text', type: 'TEXT' }, // '안내문자 발송됨', '24시간 미입금', '48시간 출고지연'
        { name: 'deep_link', type: 'TEXT' },
        { name: 'completed_at', type: 'TEXT' },
        { name: 'completed_by', type: 'TEXT' },
        { name: 'created_at', type: 'TEXT' },
      ],
      { tableName: 'sheetbot_tasks' }
    );

    // 26. sheetbot_feature_requests 테이블 생성 (맞춤 기능 제작 의뢰 및 출시알림 접수 대장)
    await safeCreateTable(
      'SheetBot 맞춤 기능 제작 의뢰 및 출시알림 대장',
      [
        { name: 'id', type: 'INTEGER', notNull: true, primaryKey: true },
        { name: 'request_type', type: 'TEXT', notNull: true }, // 'FEATURE_CUSTOM' | 'RELEASE_NOTIFY'
        { name: 'card_key', type: 'TEXT' },
        { name: 'title', type: 'TEXT', notNull: true },
        { name: 'description', type: 'TEXT' },
        { name: 'contact', type: 'TEXT', notNull: true },
        { name: 'user_email', type: 'TEXT' },
        { name: 'status', type: 'TEXT', notNull: true }, // 'PENDING' | 'IN_REVIEW' | 'DEVELOPING' | 'COMPLETED'
        { name: 'admin_notes', type: 'TEXT' },
        { name: 'created_at', type: 'TEXT' },
      ],
      { tableName: 'sheetbot_feature_requests' }
    );

    // 26. sheetbot_user_files 테이블 생성 (이용자 파일 스토리지 및 서빙 메타데이터 대장)
    await safeCreateTable(
      '이용자 파일 스토리지 대장',
      [
        { name: 'id', type: 'TEXT', notNull: true, primaryKey: true },
        { name: 'uuid', type: 'TEXT' },
        { name: 'user_email', type: 'TEXT', notNull: true },
        { name: 'category', type: 'TEXT', notNull: true },
        { name: 'original_name', type: 'TEXT' },
        { name: 'stored_filename', type: 'TEXT', notNull: true },
        { name: 'file_size', type: 'INTEGER' },
        { name: 'mime_type', type: 'TEXT' },
        { name: 'storage_path', type: 'TEXT' },
        { name: 'public_url', type: 'TEXT' },
        { name: 'created_at', type: 'TEXT' },
      ],
      { tableName: 'sheetbot_user_files' }
    );

    // 27. 기본 추천 프롬프트 시딩
    await seedDefaultPromptTemplates();

    // 23. 레거시 데이터 마이그레이션 실행
    await migrateLegacySettingsData();

    isDbInitialized = true;
    console.log('[Setup-DB] ✅ SheetBot Database schema initialized and verified.');
  } catch (err: any) {
    console.warn('[Setup-DB] Setup warning:', err.message);
  } finally {
    dbInitPromise = null;
  }
  })();

  return dbInitPromise;
}

/**
 * 기본 엄선 실무 프롬프트 템플릿 자동 시딩 함수
 */
async function seedDefaultPromptTemplates(): Promise<void> {
  try {
    const existing = await queryTable('sheetbot_prompt_templates', { limit: 1 }).catch(() => ({ rows: [] }));
    if (existing.rows && existing.rows.length > 0) return;

    const defaultPrompts = [
      {
        id: 'prompt_webapp_survey',
        category: 'WEBAPP',
        category_name: '🌐 대중 공개 웹 접수폼',
        title: '모바일 반응형 참가신청 및 설문 접수 독립 웹페이지',
        description: '구글 로그인 없이 일반 대중 누구나 스마트폰/PC로 접속해 실시간 제출하는 웹페이지(Web App)',
        prompt_text: "시트에 '접수일시, 성함, 연락처, 참여구분, 희망세션, 사전질문, 비고' 열이 있습니다. 일반 대중에게 배포할 수 있는 깔끔하고 모던한 Tailwind CSS 기반의 독립 설문/신청 웹페이지(doGet Web App)를 만들어줘. 제출 시 즉시 시트의 마지막 행에 안전하게 추가되고 감사의 완료 화면이 표시되어야 해.",
        tags: JSON.stringify(['웹앱', '설문조사', '참가신청', '비회원접수', '실시간연동']),
        icon: 'Globe',
        is_featured: 1,
        created_at: new Date().toISOString(),
      },
      {
        id: 'prompt_order_inventory',
        category: 'ORDER_INVENTORY',
        category_name: '📦 발주/재고 관리',
        title: '안전재고 미달 자동 감지 및 발주 권고서 작성',
        description: '현재고가 안전재고 이하로 떨어지면 자동으로 계산하여 발주필요목록 탭에 적재하고 알림',
        prompt_text: "재고현황 시트에서 '현재고'가 '안전재고' 이하로 떨어진 품목을 자동으로 감지하여, '발주권고목록' 탭에 해당 품목명, 규격, 부족수량, 추천발주수량을 계산하여 기록하고 상단 메뉴에 [재고 점검 실행] 기능을 만들어줘.",
        tags: JSON.stringify(['재고관리', '자동발주', '안전재고', '스케줄자동화']),
        icon: 'Package',
        is_featured: 1,
        created_at: new Date().toISOString(),
      },
      {
        id: 'prompt_ai_ocr',
        category: 'AI_OCR',
        category_name: '📑 문서/영수증 OCR',
        title: '발주서/영수증 이미지 AI 자동 판독 및 시트 행 입력',
        description: 'PDF나 영수증 이미지를 업로드하면 이지데스크 AI Caller가 표 데이터를 인식하여 시트에 기입',
        prompt_text: "시트 상단 메뉴에 [AI 영수증/발주서 판독] 사이드바를 제공하고, 영수증이나 거래명세서 이미지를 첨부하면 이지데스크 AI Caller를 통해 '거래일자, 거래처명, 품목, 공급가액, 세액, 합계'를 자동 추출하여 장부에 한 행씩 등록해줘.",
        tags: JSON.stringify(['AI OCR', '영수증인식', '거래명세서', '자동입력']),
        icon: 'FileText',
        is_featured: 1,
        created_at: new Date().toISOString(),
      },
      {
        id: 'prompt_report_stats',
        category: 'REPORT_STATS',
        category_name: '📊 보고서/자동통계',
        title: '매일 오후 6시 판매원장 일일 마감 집계 및 일보 시트 생성',
        description: '하루 매출 데이터를 자동으로 필터링 및 집계하여 깔끔한 일일 마감 리포트 탭 생성',
        prompt_text: "판매원장 시트의 오늘 일자 데이터를 자동으로 필터링하여 결제수단별 매출 합계, 베스트셀러 TOP 5, 총 객단가를 계산한 뒤 새로운 '일일마감_YYYYMMDD' 탭을 생성하고 깔끔한 테두리와 배경색 서식으로 정돈해줘.",
        tags: JSON.stringify(['일일마감', '매출보고서', '통계집계', '서식적용']),
        icon: 'BarChart3',
        is_featured: 1,
        created_at: new Date().toISOString(),
      },
      {
        id: 'prompt_data_clean',
        category: 'DATA_CLEAN',
        category_name: '🔍 데이터 정제/검증',
        title: '중복 고객 식별 및 전화번호/사업자번호 표준 서식 변환',
        description: '형식이 뒤섞인 연락처를 010-XXXX-XXXX로 표준화하고 중복 등록 고객을 자동 탐지하여 하이라이트',
        prompt_text: "고객DB 시트의 전화번호 하이픈(-) 누락이나 공백을 010-XXXX-XXXX 표준형식으로 자동 변환하고, 중복 등록된 이메일이나 연락처를 찾아 노란색 배경색으로 하이라이트 표시 및 중복 사유를 비고열에 기록해줘.",
        tags: JSON.stringify(['데이터정제', '중복제거', '전화번호정규화', '유효성검사']),
        icon: 'Sparkles',
        is_featured: 1,
        created_at: new Date().toISOString(),
      },
      {
        id: 'prompt_webapp_inquiry',
        category: 'WEBAPP',
        category_name: '🌐 대중 공개 웹 접수폼',
        title: '고객 A/S 및 1:1 상담 접수용 반응형 모바일 웹페이지',
        description: '접수번호 자동 채번(CS-YYYYMMDD-번호) 및 상태 관리(접수완료/처리중) 연동 웹앱',
        prompt_text: "고객 문의접수 시트에 '접수번호, 접수일시, 고객명, 연락처, 문의유형, 증상설명, 처리상태' 열이 있습니다. 고객이 스마트폰으로 간편하게 문의를 남길 수 있는 공개 웹페이지(Web App)를 배포하고, 접수 시 접수번호(CS-YYYYMMDD-번호)를 자동 채번하여 시트에 등록해줘.",
        tags: JSON.stringify(['고객센터', 'AS접수', '웹앱', '자동채번', '모바일최적화']),
        icon: 'Send',
        is_featured: 1,
        created_at: new Date().toISOString(),
      },
    ];

    await insertRows('sheetbot_prompt_templates', defaultPrompts);
    console.log(`[Setup-DB] ✅ Seeded ${defaultPrompts.length} default prompt templates.`);
  } catch (err: any) {
    console.warn('[Setup-DB] Prompt seeding warning:', err.message);
  }
}
