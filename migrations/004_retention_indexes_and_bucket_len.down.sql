-- =============================================================================
-- Rollback Migration: 004_retention_indexes_and_bucket_len.down.sql
-- Lưu ý: Không dùng BEGIN/COMMIT thủ công vì công cụ migration tự bọc transaction.
-- =============================================================================

DROP INDEX IF EXISTS idx_sessions_revoked_at;

DROP INDEX IF EXISTS idx_webhook_events_cleanup_expires;

CREATE INDEX idx_webhook_events_cleanup_expires
  ON webhook_events (expires_at)
  WHERE status IN ('processed', 'ignored');

ALTER TABLE auth_login_throttles
  ALTER COLUMN bucket_key TYPE VARCHAR(128);
