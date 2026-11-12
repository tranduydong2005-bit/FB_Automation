-- =============================================================================
-- Migration: 004_retention_indexes_and_bucket_len.sql
-- Bổ sung theo review kỹ thuật bước (c):
-- 1. Nâng độ dài cột auth_login_throttles.bucket_key từ VARCHAR(128) lên VARCHAR(160)
--    để đủ chứa khóa kết hợp tiền tố + địa chỉ IPv6 đầy đủ + dấu phân cách + SHA-256 hex (64 ký tự).
-- 2. Bổ sung chỉ mục phục vụ chính sách lưu giữ (retention) và dọn dẹp (cleanup-expired):
--    - Mở rộng idx_webhook_events_cleanup_expires bao gồm cả trạng thái 'failed'
--      (processed/ignored giữ 30 ngày; failed giữ 90 ngày thông qua cập nhật expires_at).
--    - Thêm partial index idx_sessions_revoked_at ON sessions (revoked_at) WHERE revoked_at IS NOT NULL
--      để dọn nhanh các phiên đã thu hồi quá hạn lưu giữ (7 ngày sau revoked_at).
-- 3. Ghi chú chuẩn hóa email chữ thường cho dữ liệu cũ:
--    Trên hệ thống có dữ liệu lịch sử trước khi áp dụng CHECK (email = lower(email)),
--    cần chạy chuẩn hóa `UPDATE users SET email = lower(btrim(email)) WHERE email <> lower(btrim(email));`
--    (hoặc tạo constraint với NOT VALID rồi VALIDATE CONSTRAINT sau khi làm sạch trùng lặp).
-- Lưu ý: Không dùng BEGIN/COMMIT thủ công vì công cụ migration tự bọc transaction.
-- =============================================================================

-- 1. Chuẩn hóa phòng ngừa cho bảng users (an toàn, idempotent)
UPDATE users
SET email = lower(btrim(email))
WHERE email <> lower(btrim(email));

-- 2. Nâng auth_login_throttles.bucket_key lên VARCHAR(160)
ALTER TABLE auth_login_throttles
  ALTER COLUMN bucket_key TYPE VARCHAR(160);

-- 3. Cập nhật index dọn dẹp webhook_events bao gồm cả trạng thái 'failed'
DROP INDEX IF EXISTS idx_webhook_events_cleanup_expires;

CREATE INDEX idx_webhook_events_cleanup_expires
  ON webhook_events (expires_at)
  WHERE status IN ('processed', 'ignored', 'failed');

-- 4. Thêm partial index cho các phiên đã bị thu hồi (revoked) phục vụ job cleanup-expired
CREATE INDEX idx_sessions_revoked_at
  ON sessions (revoked_at)
  WHERE revoked_at IS NOT NULL;
