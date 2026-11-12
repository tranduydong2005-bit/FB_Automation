-- =============================================================================
-- Rollback Migration: 001_initial_schema.down.sql
-- Lưu ý: Không dùng BEGIN/COMMIT thủ công vì công cụ migration tự bọc transaction.
-- =============================================================================

DROP TABLE IF EXISTS audit_logs CASCADE;
DROP TABLE IF EXISTS system_alerts CASCADE;
DROP TABLE IF EXISTS webhook_events CASCADE;
DROP TABLE IF EXISTS post_insights_history CASCADE;
DROP TABLE IF EXISTS post_targets CASCADE;
DROP TABLE IF EXISTS post_media CASCADE;
DROP TABLE IF EXISTS posts CASCADE;
DROP TABLE IF EXISTS recurring_schedules CASCADE;
DROP TABLE IF EXISTS media_assets CASCADE;
DROP TABLE IF EXISTS idempotency_keys CASCADE;
DROP TABLE IF EXISTS page_group_members CASCADE;
DROP TABLE IF EXISTS page_groups CASCADE;
DROP TABLE IF EXISTS user_page_permissions CASCADE;
DROP TABLE IF EXISTS fb_pages CASCADE;
DROP TABLE IF EXISTS fb_connected_accounts CASCADE;
DROP TABLE IF EXISTS oauth_states CASCADE;
DROP TABLE IF EXISTS auth_login_throttles CASCADE;
DROP TABLE IF EXISTS sessions CASCADE;
DROP TABLE IF EXISTS users CASCADE;

DROP FUNCTION IF EXISTS set_updated_at_timestamp() CASCADE;
