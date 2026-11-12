-- =============================================================================
-- Migration: 005_error_category_duplicate_target.sql
-- Bổ sung theo review kỹ thuật bước (c):
-- 1. Mở rộng CHECK constraint của cột post_targets.last_error_category để thêm
--    giá trị 'DUPLICATE_REAL_TARGET' (dùng khi dòng dry-run đang cố đổi cờ
--    is_dry_run TRUE -> FALSE trong Worker bị đụng khóa duy nhất 23505 với dòng
--    đăng thật đã tồn tại; khi đó last_error_code = NULL vì cột là INTEGER).
-- 2. Lưu ý đính chính về chuẩn hóa email chữ thường:
--    Ràng buộc chk_users_email_lowercase CHECK (email = lower(email)) nằm ở Migration 003.
--    Trên DB cũ đã có dữ liệu lịch sử trước khi chạy Migration 003, câu lệnh chuẩn hóa
--    `UPDATE users SET email = lower(btrim(email)) WHERE email <> lower(btrim(email));`
--    (kèm xử lý trùng lặp) BẮT BUỘC phải được chạy TRƯỚC Migration 003; câu UPDATE ở
--    Migration 004 không thể cứu được DB cũ nếu Migration 003 đã fail trước đó.
-- Lưu ý: Không dùng BEGIN/COMMIT thủ công vì công cụ migration tự bọc transaction.
-- =============================================================================

ALTER TABLE post_targets
  DROP CONSTRAINT IF EXISTS post_targets_last_error_category_check,
  DROP CONSTRAINT IF EXISTS chk_post_targets_last_error_category;

ALTER TABLE post_targets
  ADD CONSTRAINT chk_post_targets_last_error_category
  CHECK (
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
  );
