-- =============================================================================
-- Migration: 002_sessions_and_idempotency.sql
-- Bổ sung:
-- 1. Cột giới hạn đăng nhập sai & khóa tạm trên bảng `users`.
-- 2. Bảng `sessions`: Lưu băm SHA-256 của opaque token 32-byte ngẫu nhiên
--    (dùng cho cả Cookie HttpOnly + SameSite=Lax kèm CSRF và Bearer token).
-- 3. Bảng `idempotency_keys`: Lưu trạng thái và phản hồi của header Idempotency-Key
--    để chống tạo trùng request và trả về 409 IDEMPOTENCY_CONFLICT khi cùng khóa khác nội dung.
-- Lưu ý: Không dùng BEGIN/COMMIT thủ công vì công cụ migration tự bọc transaction.
-- =============================================================================

-- 1. Bổ sung cột theo dõi đăng nhập sai & khóa tạm tài khoản trên bảng users
ALTER TABLE users
  ADD COLUMN failed_login_attempts INTEGER NOT NULL DEFAULT 0
    CHECK (failed_login_attempts >= 0),
  ADD COLUMN last_failed_login_at TIMESTAMPTZ,
  ADD COLUMN locked_until TIMESTAMPTZ;

-- 2. Bảng phiên đăng nhập (Opaque 32-byte random token -> băm SHA-256)
CREATE TABLE sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash VARCHAR(64) NOT NULL UNIQUE,      -- SHA-256(32-byte random token)
  csrf_token_hash VARCHAR(64) NOT NULL,        -- SHA-256(CSRF token) dùng khi xác thực qua Cookie
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  ip VARCHAR(64),
  user_agent TEXT,
  CONSTRAINT chk_sessions_expires_after_created CHECK (expires_at > created_at)
);

-- Index tra cứu nhanh phiên đang hoạt động (chưa thu hồi)
CREATE INDEX idx_sessions_active_token
  ON sessions (token_hash, expires_at)
  WHERE revoked_at IS NULL;

-- Index phục vụ liệt kê & thu hồi phiên theo người dùng
CREATE INDEX idx_sessions_user_created
  ON sessions (user_id, created_at DESC);

-- 3. Bảng kiểm soát Idempotency-Key ở tầng HTTP API
CREATE TABLE idempotency_keys (
  key_hash VARCHAR(64) NOT NULL,               -- SHA-256(Idempotency-Key header)
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  endpoint VARCHAR(128) NOT NULL,              -- VD: 'POST /api/v1/posts'
  request_hash VARCHAR(64) NOT NULL,           -- SHA-256(canonical request payload)
  response_body JSONB,                         -- NULL khi request đang xử lý dở (in-flight)
  status_code SMALLINT
    CHECK (status_code IS NULL OR (status_code >= 100 AND status_code <= 599)),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (user_id, endpoint, key_hash),
  CONSTRAINT chk_idempotency_expires_after_created CHECK (expires_at > created_at)
);

CREATE INDEX idx_idempotency_keys_expires_at
  ON idempotency_keys (expires_at);
