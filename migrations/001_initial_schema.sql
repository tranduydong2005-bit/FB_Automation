-- =============================================================================
-- Migration: 001_initial_schema.sql
-- Hệ thống Quản lý Nhiều Facebook Page & Đăng bài Tự động (Graph API)
-- Database: PostgreSQL 15+ (Đã kiểm thử trên PostgreSQL 17)
-- Lưu ý:
-- 1. Không dùng BEGIN/COMMIT thủ công trong file này vì công cụ migration
--    tự động bọc toàn bộ file trong một database transaction (ACID).
-- 2. Không cần extension pgcrypto vì PostgreSQL 13+ đã tích hợp sẵn hàm
--    gen_random_uuid() ở tầng core, và mã hóa AES-256-GCM / băm SHA-256
--    được thực hiện tại tầng ứng dụng Node.js (node:crypto).
-- 3. pg-boss@12.38.2 tự quản lý schema riêng (`pgboss`) khi khởi động,
--    nên 19 bảng nghiệp vụ dưới đây nằm ở schema `public`.
-- =============================================================================

-- Hàm trigger tự động cập nhật cột updated_at khi bản ghi thay đổi
CREATE OR REPLACE FUNCTION set_updated_at_timestamp()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- =============================================================================
-- PHẦN A: NGƯỜI DÙNG, PHIÊN ĐĂNG NHẬP, CHỐNG BRUTE-FORCE & PHÂN QUYỀN (RBAC)
-- =============================================================================

CREATE TABLE users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email VARCHAR(255) NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  full_name VARCHAR(255) NOT NULL,
  role VARCHAR(32) NOT NULL CHECK (role IN ('admin', 'sub_user')),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  failed_login_attempts INTEGER NOT NULL DEFAULT 0 CHECK (failed_login_attempts >= 0),
  last_failed_login_at TIMESTAMPTZ,
  locked_until TIMESTAMPTZ,
  last_login_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_users_email_lowercase CHECK (email = lower(email))
);

CREATE TRIGGER trg_users_updated_at
BEFORE UPDATE ON users
FOR EACH ROW EXECUTE FUNCTION set_updated_at_timestamp();

-- Bảng phiên đăng nhập (Opaque 32-byte random token -> lưu băm SHA-256 hex 64 ký tự)
-- CSRF token được dẫn xuất stateless bằng HMAC-SHA256(CSRF_SERVER_SECRET, session.id) nên không lưu thô.
CREATE TABLE sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash VARCHAR(64) NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_activity_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  ip VARCHAR(64),
  user_agent TEXT,
  CONSTRAINT chk_sessions_token_hash_hex CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT chk_sessions_user_agent_len CHECK (user_agent IS NULL OR char_length(user_agent) <= 512),
  CONSTRAINT chk_sessions_expires_after_created CHECK (expires_at > created_at)
);

CREATE INDEX idx_sessions_user_created
  ON sessions (user_id, created_at DESC);

CREATE INDEX idx_sessions_expires_at
  ON sessions (expires_at);

CREATE INDEX idx_sessions_active_user
  ON sessions (user_id)
  WHERE revoked_at IS NULL;

CREATE INDEX idx_sessions_revoked_at
  ON sessions (revoked_at)
  WHERE revoked_at IS NOT NULL;

-- Bảng giới hạn tần suất đăng nhập sai theo (IP, email_hash) và IP độc lập với bảng users
CREATE TABLE auth_login_throttles (
  bucket_key VARCHAR(160) PRIMARY KEY, -- VD: 'ip_email:<ip>:<sha256_email>' hoặc 'ip:<ip>'
  attempt_count INTEGER NOT NULL DEFAULT 1 CHECK (attempt_count >= 1),
  window_started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  window_expires_at TIMESTAMPTZ NOT NULL,
  blocked_until TIMESTAMPTZ,
  CONSTRAINT chk_login_throttles_window CHECK (window_expires_at > window_started_at)
);

CREATE INDEX idx_auth_login_throttles_expires
  ON auth_login_throttles (window_expires_at);

-- =============================================================================
-- PHẦN B: KẾT NỐI OAUTH FACEBOOK & TÀI KHOẢN CHÍNH (AES-256-GCM + KEY_ID)
-- =============================================================================

-- Lưu CSRF state dùng 1 lần cho luồng OAuth Facebook Login gắn với user_id của phiên Admin
CREATE TABLE oauth_states (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  state_hash VARCHAR(64) NOT NULL UNIQUE, -- SHA-256 của chuỗi state gốc
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  login_mode VARCHAR(32) NOT NULL DEFAULT 'business'
    CHECK (login_mode IN ('standard', 'business')),
  redirect_uri TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_oauth_states_hash_hex CHECK (state_hash ~ '^[0-9a-f]{64}$')
);

CREATE INDEX idx_oauth_states_expires_at
  ON oauth_states (expires_at)
  WHERE consumed_at IS NULL;

CREATE INDEX idx_oauth_states_all_expires_at
  ON oauth_states (expires_at);

-- Tài khoản Facebook chính kết nối vào hệ thống
CREATE TABLE fb_connected_accounts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  fb_user_id VARCHAR(64) NOT NULL UNIQUE,
  fb_user_name VARCHAR(255),
  connected_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  login_mode VARCHAR(32) NOT NULL DEFAULT 'business'
    CHECK (login_mode IN ('standard', 'business')),
  login_config_id VARCHAR(128), -- Dùng cho Facebook Login for Business (FB_LOGIN_CONFIG_ID)

  -- Long-lived User Access Token mã hóa AES-256-GCM kèm key_id để hỗ trợ xoay khóa
  encrypted_user_token TEXT NOT NULL,
  encryption_key_id VARCHAR(64) NOT NULL,
  encryption_iv VARCHAR(64) NOT NULL,       -- 12-byte IV (base64/hex)
  encryption_auth_tag VARCHAR(64) NOT NULL, -- 16-byte GCM Auth Tag (base64/hex)

  granted_scopes TEXT[] NOT NULL DEFAULT '{}',
  declined_scopes TEXT[] NOT NULL DEFAULT '{}',

  token_status VARCHAR(32) NOT NULL DEFAULT 'valid'
    CHECK (token_status IN ('valid', 'expiring_soon', 'reauth_required', 'revoked')),
  token_expires_at TIMESTAMPTZ,
  data_access_expires_at TIMESTAMPTZ,
  reauth_reason TEXT,
  reauth_instructions TEXT,

  last_debugged_at TIMESTAMPTZ,
  last_synced_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TRIGGER trg_fb_connected_accounts_updated_at
BEFORE UPDATE ON fb_connected_accounts
FOR EACH ROW EXECUTE FUNCTION set_updated_at_timestamp();

-- =============================================================================
-- PHẦN C: FACEBOOK PAGES, NHÓM PAGE & PHÂN QUYỀN THEO PAGE
-- =============================================================================

CREATE TABLE fb_pages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Dùng ON DELETE RESTRICT: khi ngắt kết nối tài khoản chính, hệ thống chỉ đổi trạng thái
  -- (status = 'revoked', token_status = 'revoked'), tuyệt đối không xóa dây chuyền Page và lịch sử.
  connected_account_id UUID NOT NULL REFERENCES fb_connected_accounts(id) ON DELETE RESTRICT,
  fb_page_id VARCHAR(64) NOT NULL UNIQUE,
  page_name VARCHAR(255) NOT NULL,
  category VARCHAR(255),
  category_list JSONB NOT NULL DEFAULT '[]'::jsonb,
  tasks TEXT[] NOT NULL DEFAULT '{}', -- VD: {'MANAGE','CREATE_CONTENT','MODERATE','ADVERTISE','ANALYZE'}

  -- Page Access Token mã hóa AES-256-GCM kèm key_id
  encrypted_page_token TEXT NOT NULL,
  encryption_key_id VARCHAR(64) NOT NULL,
  encryption_iv VARCHAR(64) NOT NULL,
  encryption_auth_tag VARCHAR(64) NOT NULL,

  -- Trạng thái vận hành của Page & Token
  status VARCHAR(32) NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'revoked', 'paused', 'reauth_required')),
  token_status VARCHAR(32) NOT NULL DEFAULT 'valid'
    CHECK (token_status IN ('valid', 'expiring_soon', 'reauth_required', 'revoked')),
  reauth_reason TEXT,

  -- Cờ bật/tắt đăng tự động & lý do tạm dừng (đặc biệt khi gặp lỗi Meta 368)
  is_auto_post_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  pause_reason VARCHAR(64), -- VD: 'META_ERROR_368', 'TOKEN_EXPIRED_190', 'PAGE_REVOKED', 'MANUAL_ADMIN'
  paused_at TIMESTAMPTZ,

  -- Cấu hình giới hạn & khung giờ đăng riêng cho từng Page
  max_posts_per_day INTEGER NOT NULL DEFAULT 10
    CHECK (max_posts_per_day >= 0 AND max_posts_per_day <= 200),
  min_interval_seconds INTEGER NOT NULL DEFAULT 300
    CHECK (min_interval_seconds >= 0),
  allowed_time_windows JSONB NOT NULL DEFAULT '[{"start":"06:00","end":"23:00"}]'::jsonb,
  template_variables JSONB NOT NULL DEFAULT '{}'::jsonb, -- Biến nội dung theo Page: {"hotline": "...", "hashtag": "..."}

  -- Cấu hình danh sách metric Insights động (mặc định mảng rỗng; cấu hình sau khi đối chiếu App Dashboard)
  configured_insight_metrics TEXT[] NOT NULL DEFAULT '{}',

  -- Theo dõi cooldown khi gặp Rate Limit (4, 17, 32, 613) hoặc BUC 80001
  buc_cooldown_until TIMESTAMPTZ,
  last_buc_usage_json JSONB,

  webhook_subscribed BOOLEAN NOT NULL DEFAULT FALSE,
  last_synced_at TIMESTAMPTZ,
  last_token_checked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_fb_pages_connected_account ON fb_pages (connected_account_id);
CREATE INDEX idx_fb_pages_status_auto_post ON fb_pages (status, is_auto_post_enabled);

CREATE TRIGGER trg_fb_pages_updated_at
BEFORE UPDATE ON fb_pages
FOR EACH ROW EXECUTE FUNCTION set_updated_at_timestamp();

-- Phân quyền người dùng phụ (sub_user) trên từng Page cụ thể (Least Privilege: mặc định FALSE)
CREATE TABLE user_page_permissions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  page_id UUID NOT NULL REFERENCES fb_pages(id) ON DELETE CASCADE,
  can_create_post BOOLEAN NOT NULL DEFAULT FALSE,
  can_schedule_post BOOLEAN NOT NULL DEFAULT FALSE,
  can_publish_now BOOLEAN NOT NULL DEFAULT FALSE,
  can_view_insights BOOLEAN NOT NULL DEFAULT FALSE,
  granted_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, page_id)
);

CREATE INDEX idx_user_page_permissions_user ON user_page_permissions (user_id);
CREATE INDEX idx_user_page_permissions_page ON user_page_permissions (page_id);

CREATE TRIGGER trg_user_page_permissions_updated_at
BEFORE UPDATE ON user_page_permissions
FOR EACH ROW EXECUTE FUNCTION set_updated_at_timestamp();

-- Nhóm Page phục vụ đăng bài hàng loạt (Bulk Publishing theo nhóm)
CREATE TABLE page_groups (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name VARCHAR(128) NOT NULL UNIQUE,
  description TEXT,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TRIGGER trg_page_groups_updated_at
BEFORE UPDATE ON page_groups
FOR EACH ROW EXECUTE FUNCTION set_updated_at_timestamp();

CREATE TABLE page_group_members (
  group_id UUID NOT NULL REFERENCES page_groups(id) ON DELETE CASCADE,
  page_id UUID NOT NULL REFERENCES fb_pages(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (group_id, page_id)
);

CREATE INDEX idx_page_group_members_page ON page_group_members (page_id);

-- =============================================================================
-- PHẦN D: IDEMPOTENCY KEYS, MEDIA ASSETS, LỊCH LẶP LẠI, BÀI ĐĂNG GỐC & PAGE ĐÍCH
-- =============================================================================

-- Bảng kiểm soát Idempotency-Key ở tầng HTTP API (chỉ lưu 2xx và 5 mã 4xx nghiệp vụ)
CREATE TABLE idempotency_keys (
  key_hash VARCHAR(64) NOT NULL,               -- SHA-256(Idempotency-Key header)
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  endpoint VARCHAR(128) NOT NULL,              -- VD: 'POST /api/v1/posts'
  request_hash VARCHAR(64) NOT NULL,           -- SHA-256(canonical request payload)
  response_body JSONB,                         -- NULL khi request đang xử lý dở (in-flight)
  status_code SMALLINT
    CHECK (status_code IS NULL OR (status_code >= 100 AND status_code <= 599)),
  locked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  locked_until TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '2 minutes'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (user_id, endpoint, key_hash),
  CONSTRAINT chk_idempotency_expires_after_created CHECK (expires_at > created_at),
  CONSTRAINT chk_idempotency_key_hash_hex CHECK (key_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT chk_idempotency_request_hash_hex CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT chk_idempotency_response_status_pair CHECK (
    (status_code IS NULL AND response_body IS NULL)
    OR
    (
      status_code IS NOT NULL
      AND response_body IS NOT NULL
      AND ((status_code BETWEEN 200 AND 299) OR status_code IN (400, 403, 404, 409, 422))
    )
  )
);

CREATE INDEX idx_idempotency_keys_expires_at
  ON idempotency_keys (expires_at);

-- Lưu trữ thông tin file ảnh/video (ưu tiên upload local qua multer trước, hỗ trợ URL sau)
CREATE TABLE media_assets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  uploaded_by UUID REFERENCES users(id) ON DELETE SET NULL,
  source_type VARCHAR(32) NOT NULL DEFAULT 'local_file'
    CHECK (source_type IN ('local_file', 'remote_url')),
  media_type VARCHAR(16) NOT NULL
    CHECK (media_type IN ('image', 'video')),
  original_filename VARCHAR(255),
  mime_type VARCHAR(128) NOT NULL,
  file_size_bytes BIGINT CHECK (file_size_bytes IS NULL OR file_size_bytes > 0),
  storage_path TEXT, -- Đường dẫn tương đối ngoài public do multer lưu
  remote_url TEXT,   -- URL media từ bên ngoài (chống SSRF)
  sha256_checksum VARCHAR(64) NOT NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'ready'
    CHECK (status IN ('ready', 'archived', 'deleted')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_media_source_location CHECK (
    (source_type = 'local_file' AND storage_path IS NOT NULL) OR
    (source_type = 'remote_url' AND remote_url IS NOT NULL)
  ),
  CONSTRAINT chk_media_assets_checksum_hex CHECK (sha256_checksum ~ '^[0-9a-f]{64}$')
);

CREATE INDEX idx_media_assets_checksum ON media_assets (sha256_checksum);

-- Cấu hình lịch đăng lặp lại hằng ngày / hằng tuần theo múi giờ Asia/Ho_Chi_Minh
CREATE TABLE recurring_schedules (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  created_by UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  title VARCHAR(255) NOT NULL,
  post_type VARCHAR(32) NOT NULL
    CHECK (post_type IN ('text', 'link', 'photo', 'multi_photo', 'video')),
  base_message TEXT NOT NULL DEFAULT '',
  link_url TEXT,
  media_asset_ids UUID[] NOT NULL DEFAULT '{}',
  frequency VARCHAR(16) NOT NULL
    CHECK (frequency IN ('daily', 'weekly')),
  days_of_week SMALLINT[] NOT NULL DEFAULT '{}', -- 1=Thứ Hai .. 7=Chủ Nhật (dùng khi frequency='weekly')
  time_of_day TIME NOT NULL,                     -- Giờ chạy theo múi giờ cấu hình (VD: 09:00:00)
  timezone VARCHAR(64) NOT NULL DEFAULT 'Asia/Ho_Chi_Minh',
  stagger_delay_sec INTEGER NOT NULL DEFAULT 60 CHECK (stagger_delay_sec >= 0),
  jitter_max_sec INTEGER NOT NULL DEFAULT 30 CHECK (jitter_max_sec >= 0),
  target_page_ids UUID[] NOT NULL DEFAULT '{}',
  target_group_ids UUID[] NOT NULL DEFAULT '{}',
  page_variants JSONB NOT NULL DEFAULT '{}'::jsonb, -- {"<page_uuid>": "Nội dung biến thể riêng"}
  is_dry_run BOOLEAN NOT NULL DEFAULT TRUE,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  start_date DATE NOT NULL DEFAULT CURRENT_DATE,
  end_date DATE,
  last_run_at TIMESTAMPTZ,
  next_run_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_recurring_schedules_next_run
  ON recurring_schedules (next_run_at)
  WHERE is_active = TRUE;

CREATE TRIGGER trg_recurring_schedules_updated_at
BEFORE UPDATE ON recurring_schedules
FOR EACH ROW EXECUTE FUNCTION set_updated_at_timestamp();

-- Bài đăng gốc (Master Post)
-- Vòng đời: draft -> scheduled -> processing -> completed / partial_failed / failed (hoặc cancelled)
CREATE TABLE posts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  author_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  recurring_schedule_id UUID REFERENCES recurring_schedules(id) ON DELETE SET NULL,
  title VARCHAR(255),
  post_type VARCHAR(32) NOT NULL
    CHECK (post_type IN ('text', 'link', 'photo', 'multi_photo', 'video')),
  base_message TEXT NOT NULL DEFAULT '',
  link_url TEXT,
  status VARCHAR(32) NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'scheduled', 'processing', 'completed', 'partial_failed', 'failed', 'cancelled')),
  schedule_mode VARCHAR(32) NOT NULL DEFAULT 'internal'
    CHECK (schedule_mode IN ('immediate', 'internal', 'fb_native')),
  scheduled_at TIMESTAMPTZ, -- Quy đổi sang UTC từ giờ nhập Asia/Ho_Chi_Minh
  timezone VARCHAR(64) NOT NULL DEFAULT 'Asia/Ho_Chi_Minh',
  stagger_delay_sec INTEGER NOT NULL DEFAULT 0 CHECK (stagger_delay_sec >= 0),
  jitter_max_sec INTEGER NOT NULL DEFAULT 0 CHECK (jitter_max_sec >= 0),
  dedup_window_hours INTEGER NOT NULL DEFAULT 24 CHECK (dedup_window_hours >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_posts_author_status ON posts (author_id, status);
CREATE INDEX idx_posts_scheduled_at ON posts (scheduled_at) WHERE status = 'scheduled';

CREATE TRIGGER trg_posts_updated_at
BEFORE UPDATE ON posts
FOR EACH ROW EXECUTE FUNCTION set_updated_at_timestamp();

-- Liên kết bài đăng với danh sách ảnh/video theo thứ tự
CREATE TABLE post_media (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  post_id UUID NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  media_asset_id UUID NOT NULL REFERENCES media_assets(id) ON DELETE RESTRICT,
  sort_order SMALLINT NOT NULL DEFAULT 0 CHECK (sort_order >= 0),
  alt_text TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (post_id, sort_order),
  UNIQUE (post_id, media_asset_id)
);

-- Trạng thái đăng riêng trên từng Page đích (1 job độc lập / Page)
CREATE TABLE post_targets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  post_id UUID NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  -- Dùng ON DELETE RESTRICT cho page_id: khi ngắt kết nối hoặc Page bị thu hồi quyền,
  -- chỉ đổi trạng thái Page (status = 'revoked'), không xóa lịch sử bài đăng của Page.
  page_id UUID NOT NULL REFERENCES fb_pages(id) ON DELETE RESTRICT,

  -- Biến thể nội dung & chống trùng lặp (content_hash)
  variant_message TEXT,
  rendered_message TEXT NOT NULL,
  content_hash VARCHAR(64) NOT NULL, -- SHA-256(normalized_message + link + sorted_media_checksums)

  -- Chế độ lên lịch & thời điểm thực thi (đã cộng giãn cách + jitter)
  schedule_mode VARCHAR(32) NOT NULL DEFAULT 'internal'
    CHECK (schedule_mode IN ('immediate', 'internal', 'fb_native')),
  scheduled_for TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  fb_scheduled_publish_time BIGINT, -- Unix timestamp khi dùng scheduled_publish_time của FB (10 phút - 30 ngày)

  -- Trạng thái riêng của từng Page đích
  status VARCHAR(32) NOT NULL DEFAULT 'draft'
    CHECK (status IN (
      'draft',
      'scheduled',
      'scheduled_on_fb',
      'publishing',
      'published',
      'failed_retryable',
      'failed',
      'cancelled'
    )),

  -- Quản lý Queue, Idempotency & Kết quả từ Facebook
  queue_job_id VARCHAR(128),
  idempotency_key VARCHAR(128) NOT NULL UNIQUE,
  fb_post_id VARCHAR(128),
  fb_permalink_url TEXT,
  fb_unpublished_media_ids JSONB NOT NULL DEFAULT '[]'::jsonb, -- Lưu media_fbid khi đăng nhiều ảnh

  -- Hỗ trợ DRY_RUN=true (mặc định)
  is_dry_run BOOLEAN NOT NULL DEFAULT TRUE,
  dry_run_payload JSONB,

  -- Theo dõi Retry, Lease/Heartbeat & Đối soát bài kẹt (stuck-publishing-reconcile)
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  max_attempts INTEGER NOT NULL DEFAULT 5 CHECK (max_attempts >= 1),
  publishing_started_at TIMESTAMPTZ,
  publishing_heartbeat_at TIMESTAMPTZ,
  publishing_lease_expires_at TIMESTAMPTZ,
  published_at TIMESTAMPTZ,
  next_retry_at TIMESTAMPTZ,
  needs_reconcile BOOLEAN NOT NULL DEFAULT FALSE,
  reconciled_at TIMESTAMPTZ,
  reconcile_status VARCHAR(32)
    CHECK (reconcile_status IS NULL OR reconcile_status IN (
      'matched_published',
      'matched_scheduled',
      'not_found_retried',
      'not_found_failed',
      'drift_detected'
    )),
  reconcile_note TEXT,

  -- Phân loại lỗi Graph API & lỗi nội bộ chi tiết
  last_error_code INTEGER,
  last_error_subcode INTEGER,
  last_error_category VARCHAR(64),
  last_error_message TEXT,
  last_fbtrace_id VARCHAR(128),

  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT uq_post_targets_post_page_dry_run UNIQUE (post_id, page_id, is_dry_run),
  CONSTRAINT chk_post_targets_content_hash_hex CHECK (content_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT chk_post_targets_last_error_category CHECK (
    last_error_category IS NULL OR last_error_category IN (
      'TOKEN_EXPIRED_190',
      'PAGE_BLOCKED_368',
      'INVALID_INPUT_OR_PERMISSION',
      'RATE_LIMIT_OR_BUC',
      'TRANSIENT_NETWORK_OR_5XX',
      'STUCK_RECONCILE_UNCONFIRMED',
      'INTERNAL_ERROR',
      'DUPLICATE_REAL_TARGET'
    )
  ),

  -- Ràng buộc toàn vẹn giữa trạng thái đăng thật, dry-run và fb_post_id:
  -- 1) Dòng is_dry_run = TRUE tuyệt đối không được có fb_post_id (bắt buộc fb_post_id IS NULL).
  -- 2) Dòng đăng thật (is_dry_run = FALSE) khi status = 'published' bắt buộc phải có fb_post_id hợp lệ (khác NULL và không rỗng).
  CONSTRAINT chk_post_targets_fb_post_id_dry_run CHECK (
    (is_dry_run = TRUE AND fb_post_id IS NULL)
    OR
    (
      is_dry_run = FALSE
      AND (fb_post_id IS NULL OR btrim(fb_post_id) <> '')
      AND (status <> 'published' OR fb_post_id IS NOT NULL)
    )
  )
);

-- Index chống trùng nội dung (content_hash) trên cùng 1 Page (chỉ áp dụng cho bài đăng thật).
-- LƯU Ý QUAN TRỌNG: Truy vấn kiểm tra trùng lặp nội dung trong ứng dụng BẮT BUỘC phải có điều kiện
-- `WHERE page_id = $1 AND content_hash = $2 AND is_dry_run = FALSE AND status NOT IN ('cancelled', 'failed', 'draft')`
-- để khớp với partial index này và loại bỏ hoàn toàn các dòng chạy thử (dry-run).
CREATE INDEX idx_post_targets_page_content_hash
  ON post_targets (page_id, content_hash, created_at DESC)
  WHERE is_dry_run = FALSE AND status NOT IN ('cancelled', 'failed', 'draft');

-- Index kiểm tra hạn mức số bài/ngày và khoảng cách giữa các bài trên cùng Page (chỉ tính bài đăng thật).
-- LƯU Ý QUAN TRỌNG: Truy vấn đếm số bài đã đăng trong ngày hoặc kiểm tra khoảng cách đăng gần nhất
-- BẮT BUỘC phải có điều kiện `WHERE page_id = $1 AND status = 'published' AND is_dry_run = FALSE`
-- để khớp với partial index này và không tính các dòng chạy thử (dry-run) vào hạn mức của Page.
CREATE INDEX idx_post_targets_page_published_at
  ON post_targets (page_id, published_at DESC)
  WHERE status = 'published' AND is_dry_run = FALSE;

-- Index phục vụ job quét bài kẹt ở trạng thái 'publishing' (stuck-publishing-reconcile)
CREATE INDEX idx_post_targets_stuck_publishing
  ON post_targets (publishing_lease_expires_at, publishing_started_at, updated_at)
  WHERE status = 'publishing';

-- Index phục vụ đối soát các bài hẹn giờ trực tiếp trên Facebook (scheduled_on_fb)
CREATE INDEX idx_post_targets_scheduled_on_fb
  ON post_targets (page_id, fb_scheduled_publish_time)
  WHERE status = 'scheduled_on_fb';

CREATE TRIGGER trg_post_targets_updated_at
BEFORE UPDATE ON post_targets
FOR EACH ROW EXECUTE FUNCTION set_updated_at_timestamp();

-- =============================================================================
-- PHẦN E: THỐNG KÊ BÀI ĐĂNG TIME-SERIES (INSIGHTS)
-- =============================================================================

CREATE TABLE post_insights_history (
  id BIGSERIAL PRIMARY KEY,
  -- Dùng ON DELETE RESTRICT cho cả post_target_id và page_id để bảo toàn lịch sử thống kê
  -- trong chuỗi fb_connected_accounts -> fb_pages -> post_targets -> post_insights_history.
  post_target_id UUID NOT NULL REFERENCES post_targets(id) ON DELETE RESTRICT,
  page_id UUID NOT NULL REFERENCES fb_pages(id) ON DELETE RESTRICT,
  fb_post_id VARCHAR(128) NOT NULL,
  fetched_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  -- Lấy từ Post node (?fields=reactions.summary(total_count),comments.summary(total_count),shares)
  reactions_count INTEGER NOT NULL DEFAULT 0,
  comments_count INTEGER NOT NULL DEFAULT 0,
  shares_count INTEGER NOT NULL DEFAULT 0,

  -- Lấy từ /{fb_post_id}/insights với danh sách metric cấu hình động
  reach_count INTEGER,
  reach_metric_name VARCHAR(128),
  raw_insights_payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  deprecated_metrics TEXT[] NOT NULL DEFAULT '{}',

  is_dry_run BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE INDEX idx_post_insights_target_fetched
  ON post_insights_history (post_target_id, fetched_at DESC);

CREATE INDEX idx_post_insights_page_fetched
  ON post_insights_history (page_id, fetched_at DESC);

-- =============================================================================
-- PHẦN F: WEBHOOK EVENTS, CẢNH BÁO HỆ THỐNG & AUDIT LOGS
-- =============================================================================

CREATE TABLE webhook_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  delivery_hash VARCHAR(64) NOT NULL UNIQUE, -- Chống xử lý trùng lặp gói tin webhook
  object_type VARCHAR(64) NOT NULL,
  fb_page_id VARCHAR(64),
  page_id UUID REFERENCES fb_pages(id) ON DELETE SET NULL,
  field VARCHAR(64),
  item_type VARCHAR(64),
  verb VARCHAR(32),
  fb_post_id VARCHAR(128),
  fb_comment_id VARCHAR(128),
  event_timestamp TIMESTAMPTZ,
  payload JSONB NOT NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'processing', 'processed', 'failed', 'ignored')),
  error_message TEXT,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  processed_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '30 days'),
  CONSTRAINT chk_webhook_events_delivery_hash_hex CHECK (delivery_hash ~ '^[0-9a-f]{64}$')
);

CREATE INDEX idx_webhook_events_status_received
  ON webhook_events (status, received_at)
  WHERE status IN ('pending', 'processing');

CREATE INDEX idx_webhook_events_fb_page
  ON webhook_events (fb_page_id, received_at DESC);

CREATE INDEX idx_webhook_events_cleanup_expires
  ON webhook_events (expires_at)
  WHERE status IN ('processed', 'ignored', 'failed');

-- Bảng cảnh báo vận hành (Reauth 190, Khoá Page 368, Gỡ quyền Page, BUC 80001, Bài kẹt, Metric bị đổi tên)
CREATE TABLE system_alerts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  alert_type VARCHAR(64) NOT NULL
    CHECK (alert_type IN (
      'REAUTH_REQUIRED',
      'PAGE_PAUSED_368',
      'PAGE_REVOKED',
      'RATE_LIMIT_BUC_80001',
      'STUCK_POST_UNCONFIRMED',
      'INSIGHT_METRIC_DEPRECATED'
    )),
  severity VARCHAR(16) NOT NULL
    CHECK (severity IN ('info', 'warning', 'critical')),
  connected_account_id UUID REFERENCES fb_connected_accounts(id) ON DELETE CASCADE,
  page_id UUID REFERENCES fb_pages(id) ON DELETE CASCADE,
  post_target_id UUID REFERENCES post_targets(id) ON DELETE SET NULL,
  title VARCHAR(255) NOT NULL,
  message TEXT NOT NULL,
  action_instructions TEXT, -- Hướng dẫn từng bước rõ ràng cho Admin (VD: cách đăng nhập lại OAuth)
  is_resolved BOOLEAN NOT NULL DEFAULT FALSE,
  resolved_at TIMESTAMPTZ,
  resolved_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_system_alerts_unresolved
  ON system_alerts (created_at DESC)
  WHERE is_resolved = FALSE;

-- Nhật ký kiểm toán (Audit Log) theo người dùng và Page (metadata đã qua bộ lọc che token/secret)
CREATE TABLE audit_logs (
  id BIGSERIAL PRIMARY KEY,
  user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  page_id UUID REFERENCES fb_pages(id) ON DELETE SET NULL,
  action VARCHAR(128) NOT NULL,
  entity_type VARCHAR(64) NOT NULL,
  entity_id VARCHAR(128),
  ip_address VARCHAR(64),
  user_agent TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_audit_logs_user_agent_len CHECK (user_agent IS NULL OR char_length(user_agent) <= 512)
);

CREATE INDEX idx_audit_logs_user_created ON audit_logs (user_id, created_at DESC);
CREATE INDEX idx_audit_logs_page_created ON audit_logs (page_id, created_at DESC);
CREATE INDEX idx_audit_logs_action_created ON audit_logs (action, created_at DESC);
