-- =============================================================================
-- Rollback Migration: 005_error_category_duplicate_target.down.sql
-- Lưu ý: Không dùng BEGIN/COMMIT thủ công vì công cụ migration tự bọc transaction.
-- =============================================================================

UPDATE post_targets
SET last_error_category = 'INTERNAL_ERROR'
WHERE last_error_category = 'DUPLICATE_REAL_TARGET';

ALTER TABLE post_targets
  DROP CONSTRAINT IF EXISTS chk_post_targets_last_error_category,
  DROP CONSTRAINT IF EXISTS post_targets_last_error_category_check;

ALTER TABLE post_targets
  ADD CONSTRAINT post_targets_last_error_category_check
  CHECK (
    last_error_category IS NULL OR last_error_category IN (
      'TOKEN_EXPIRED_190',
      'PAGE_BLOCKED_368',
      'INVALID_INPUT_OR_PERMISSION',
      'RATE_LIMIT_OR_BUC',
      'TRANSIENT_NETWORK_OR_5XX',
      'STUCK_RECONCILE_UNCONFIRMED',
      'INTERNAL_ERROR'
    )
  );
