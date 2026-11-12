-- =============================================================================
-- Rollback Migration: 003_security_quotas_and_cleanup.down.sql
-- Lưu ý: Không dùng BEGIN/COMMIT thủ công vì công cụ migration tự bọc transaction.
-- =============================================================================

ALTER TABLE audit_logs
  DROP CONSTRAINT IF EXISTS chk_audit_logs_user_agent_len;

DROP INDEX IF EXISTS idx_webhook_events_cleanup_expires;

ALTER TABLE webhook_events
  DROP CONSTRAINT IF EXISTS chk_webhook_events_delivery_hash_hex,
  DROP COLUMN IF EXISTS expires_at;

ALTER TABLE media_assets
  DROP CONSTRAINT IF EXISTS chk_media_assets_checksum_hex;

DROP INDEX IF EXISTS idx_oauth_states_all_expires_at;

ALTER TABLE oauth_states
  DROP CONSTRAINT IF EXISTS chk_oauth_states_hash_hex;

DROP INDEX IF EXISTS idx_post_targets_stuck_publishing;

CREATE INDEX idx_post_targets_stuck_publishing
  ON post_targets (publishing_started_at, updated_at)
  WHERE status = 'publishing';

ALTER TABLE post_targets
  DROP CONSTRAINT IF EXISTS chk_post_targets_content_hash_hex,
  DROP COLUMN IF EXISTS needs_reconcile,
  DROP COLUMN IF EXISTS publishing_lease_expires_at,
  DROP COLUMN IF EXISTS publishing_heartbeat_at,
  DROP CONSTRAINT IF EXISTS uq_post_targets_post_page_dry_run,
  ADD CONSTRAINT post_targets_post_id_page_id_key UNIQUE (post_id, page_id);

ALTER TABLE recurring_schedules
  DROP COLUMN IF EXISTS is_dry_run;

ALTER TABLE user_page_permissions
  ALTER COLUMN can_view_insights SET DEFAULT TRUE,
  ALTER COLUMN can_publish_now SET DEFAULT TRUE,
  ALTER COLUMN can_schedule_post SET DEFAULT TRUE,
  ALTER COLUMN can_create_post SET DEFAULT TRUE;

ALTER TABLE idempotency_keys
  DROP CONSTRAINT IF EXISTS chk_idempotency_response_status_pair,
  DROP CONSTRAINT IF EXISTS chk_idempotency_request_hash_hex,
  DROP CONSTRAINT IF EXISTS chk_idempotency_key_hash_hex,
  DROP COLUMN IF EXISTS locked_until,
  DROP COLUMN IF EXISTS locked_at;

DROP TABLE IF EXISTS auth_login_throttles CASCADE;

DROP INDEX IF EXISTS idx_sessions_active_user;
DROP INDEX IF EXISTS idx_sessions_expires_at;

CREATE INDEX idx_sessions_active_token
  ON sessions (token_hash, expires_at)
  WHERE revoked_at IS NULL;

UPDATE sessions SET csrf_token_hash = repeat('0', 64) WHERE csrf_token_hash IS NULL;

ALTER TABLE sessions
  DROP CONSTRAINT IF EXISTS chk_sessions_user_agent_len,
  DROP CONSTRAINT IF EXISTS chk_sessions_token_hash_hex,
  DROP COLUMN IF EXISTS last_activity_at,
  ALTER COLUMN csrf_token_hash SET NOT NULL;

ALTER TABLE users
  DROP CONSTRAINT IF EXISTS chk_users_email_lowercase;
