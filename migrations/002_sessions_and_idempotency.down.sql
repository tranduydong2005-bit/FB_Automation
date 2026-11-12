-- =============================================================================
-- Rollback Migration: 002_sessions_and_idempotency.down.sql
-- Lưu ý: Không dùng BEGIN/COMMIT thủ công vì công cụ migration tự bọc transaction.
-- =============================================================================

DROP TABLE IF EXISTS idempotency_keys CASCADE;
DROP TABLE IF EXISTS sessions CASCADE;

ALTER TABLE users
  DROP COLUMN IF EXISTS locked_until,
  DROP COLUMN IF EXISTS last_failed_login_at,
  DROP COLUMN IF EXISTS failed_login_attempts;
