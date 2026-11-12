-- =============================================================================
-- Migration: 003_security_quotas_and_cleanup.sql
-- Bổ sung theo review kỹ thuật bước (c):
-- 1. users: CHECK email = lower(email).
-- 2. sessions: thêm last_activity_at (idle timeout), bỏ idx_sessions_active_token,
--    thêm idx_sessions_expires_at và idx_sessions_active_user (WHERE revoked_at IS NULL),
--    bỏ NOT NULL của csrf_token_hash (vì CSRF dẫn xuất HMAC(server_secret, session_id)),
--    CHECK độ dài/định dạng hex 64 ký tự cho token_hash, giới hạn độ dài user_agent <= 512.
-- 3. auth_login_throttles: bảng giới hạn đăng nhập sai theo (IP, email) và IP độc lập bảng users.
-- 4. idempotency_keys: thêm locked_at, locked_until (in-flight lease), CHECK hex 64 ký tự cho
--    key_hash/request_hash, CHECK cặp (response_body, status_code) chỉ lưu 2xx và 4xx nghiệp vụ.
-- 5. user_page_permissions: đổi DEFAULT của các cờ quyền sang FALSE (Least Privilege).
-- 6. recurring_schedules: thêm cột is_dry_run BOOLEAN NOT NULL DEFAULT TRUE.
-- 7. post_targets: đổi UNIQUE(post_id, page_id) thành UNIQUE(post_id, page_id, is_dry_run)
--    để dry-run và đăng thật không đụng nhau; thêm publishing_heartbeat_at,
--    publishing_lease_expires_at, needs_reconcile; CHECK hex 64 ký tự cho content_hash.
-- 8. Kiểm tra hex 64 ký tự cho state_hash, sha256_checksum, delivery_hash; giới hạn
--    audit_logs.user_agent <= 512; thêm expires_at (retention 30 ngày) cho webhook_events
--    và index phục vụ cron job cleanup-expired.
-- Lưu ý: Không dùng BEGIN/COMMIT thủ công vì công cụ migration tự bọc transaction.
-- =============================================================================

-- 1. Ràng buộc email chữ thường trên bảng users
ALTER TABLE users
  ADD CONSTRAINT chk_users_email_lowercase CHECK (email = lower(email));

-- 2. Cập nhật bảng sessions: idle timeout, indexes mới, CHECK hash & user_agent
ALTER TABLE sessions
  ALTER COLUMN csrf_token_hash DROP NOT NULL,
  ADD COLUMN last_activity_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ADD CONSTRAINT chk_sessions_token_hash_hex CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT chk_sessions_user_agent_len CHECK (user_agent IS NULL OR char_length(user_agent) <= 512);

DROP INDEX IF EXISTS idx_sessions_active_token;

CREATE INDEX idx_sessions_expires_at
  ON sessions (expires_at);

CREATE INDEX idx_sessions_active_user
  ON sessions (user_id)
  WHERE revoked_at IS NULL;

-- 3. Bảng giới hạn tần suất đăng nhập theo (IP, email) và IP độc lập với bảng users
CREATE TABLE auth_login_throttles (
  bucket_key VARCHAR(128) PRIMARY KEY, -- VD: 'ip_email:<ip>:<sha256_email>' hoặc 'ip:<ip>'
  attempt_count INTEGER NOT NULL DEFAULT 1 CHECK (attempt_count >= 1),
  window_started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  window_expires_at TIMESTAMPTZ NOT NULL,
  blocked_until TIMESTAMPTZ,
  CONSTRAINT chk_login_throttles_window CHECK (window_expires_at > window_started_at)
);

CREATE INDEX idx_auth_login_throttles_expires
  ON auth_login_throttles (window_expires_at);

-- 4. Cập nhật bảng idempotency_keys: in-flight lock, CHECK hex & chỉ lưu 2xx / 4xx nghiệp vụ
ALTER TABLE idempotency_keys
  ADD COLUMN locked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ADD COLUMN locked_until TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '2 minutes'),
  ADD CONSTRAINT chk_idempotency_key_hash_hex CHECK (key_hash ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT chk_idempotency_request_hash_hex CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT chk_idempotency_response_status_pair CHECK (
    (status_code IS NULL AND response_body IS NULL)
    OR
    (
      status_code IS NOT NULL
      AND response_body IS NOT NULL
      AND ((status_code BETWEEN 200 AND 299) OR status_code IN (400, 403, 404, 409, 422))
    )
  );

-- 5. Đổi mặc định quyền trên user_page_permissions thành FALSE (Least Privilege)
ALTER TABLE user_page_permissions
  ALTER COLUMN can_create_post SET DEFAULT FALSE,
  ALTER COLUMN can_schedule_post SET DEFAULT FALSE,
  ALTER COLUMN can_publish_now SET DEFAULT FALSE,
  ALTER COLUMN can_view_insights SET DEFAULT FALSE;

-- 6. Thêm is_dry_run cho recurring_schedules
ALTER TABLE recurring_schedules
  ADD COLUMN is_dry_run BOOLEAN NOT NULL DEFAULT TRUE;

-- 7. Cập nhật post_targets: tách UNIQUE theo is_dry_run, thêm lease/heartbeat & needs_reconcile
ALTER TABLE post_targets
  DROP CONSTRAINT IF EXISTS post_targets_post_id_page_id_key,
  ADD CONSTRAINT uq_post_targets_post_page_dry_run UNIQUE (post_id, page_id, is_dry_run),
  ADD COLUMN publishing_heartbeat_at TIMESTAMPTZ,
  ADD COLUMN publishing_lease_expires_at TIMESTAMPTZ,
  ADD COLUMN needs_reconcile BOOLEAN NOT NULL DEFAULT FALSE,
  ADD CONSTRAINT chk_post_targets_content_hash_hex CHECK (content_hash ~ '^[0-9a-f]{64}$');

DROP INDEX IF EXISTS idx_post_targets_stuck_publishing;

CREATE INDEX idx_post_targets_stuck_publishing
  ON post_targets (publishing_lease_expires_at, publishing_started_at, updated_at)
  WHERE status = 'publishing';

-- 8. Bổ sung CHECK độ dài/hex cho các cột hash, giới hạn user_agent, và retention cho cleanup-expired
ALTER TABLE oauth_states
  ADD CONSTRAINT chk_oauth_states_hash_hex CHECK (state_hash ~ '^[0-9a-f]{64}$');

CREATE INDEX idx_oauth_states_all_expires_at
  ON oauth_states (expires_at);

ALTER TABLE media_assets
  ADD CONSTRAINT chk_media_assets_checksum_hex CHECK (sha256_checksum ~ '^[0-9a-f]{64}$');

ALTER TABLE webhook_events
  ADD COLUMN expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '30 days'),
  ADD CONSTRAINT chk_webhook_events_delivery_hash_hex CHECK (delivery_hash ~ '^[0-9a-f]{64}$');

CREATE INDEX idx_webhook_events_cleanup_expires
  ON webhook_events (expires_at)
  WHERE status IN ('processed', 'ignored');

ALTER TABLE audit_logs
  ADD CONSTRAINT chk_audit_logs_user_agent_len CHECK (user_agent IS NULL OR char_length(user_agent) <= 512);
