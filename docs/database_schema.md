# [Bước b & c] Thiết kế Schema Database (PostgreSQL Migration 001, 002, 003, 004, 005) & Giải thích

Tài liệu này mô tả chi tiết schema cơ sở dữ liệu PostgreSQL (đã kiểm thử thực tế trên PostgreSQL 17), bám sát kiến trúc tại [architecture.md](file:///Users/wter/Downloads/FB_Automation/docs/architecture.md) và đã cập nhật đầy đủ theo review kỹ thuật.

Các file migration & kiểm thử:
- Migration 001 (16 bảng cốt lõi): [001_initial_schema.sql](file:///Users/wter/Downloads/FB_Automation/migrations/001_initial_schema.sql) / [001_initial_schema.down.sql](file:///Users/wter/Downloads/FB_Automation/migrations/001_initial_schema.down.sql)
- Migration 002 (`sessions`, `idempotency_keys`, lockout columns): [002_sessions_and_idempotency.sql](file:///Users/wter/Downloads/FB_Automation/migrations/002_sessions_and_idempotency.sql) / [002_sessions_and_idempotency.down.sql](file:///Users/wter/Downloads/FB_Automation/migrations/002_sessions_and_idempotency.down.sql)
- Migration 003 (Bảo mật nâng cao, Lease/Heartbeat, tách UNIQUE dry-run, `auth_login_throttles`, index cho `cleanup-expired`): [003_security_quotas_and_cleanup.sql](file:///Users/wter/Downloads/FB_Automation/migrations/003_security_quotas_and_cleanup.sql) / [003_security_quotas_and_cleanup.down.sql](file:///Users/wter/Downloads/FB_Automation/migrations/003_security_quotas_and_cleanup.down.sql)
- Migration 004 (Nâng `auth_login_throttles.bucket_key` lên `VARCHAR(160)`, index lưu giữ `webhook_events` trạng thái `failed` & `sessions` đã `revoked`): [004_retention_indexes_and_bucket_len.sql](file:///Users/wter/Downloads/FB_Automation/migrations/004_retention_indexes_and_bucket_len.sql) / [004_retention_indexes_and_bucket_len.down.sql](file:///Users/wter/Downloads/FB_Automation/migrations/004_retention_indexes_and_bucket_len.down.sql)
- Migration 005 (Thêm `'DUPLICATE_REAL_TARGET'` vào `CHECK` của `post_targets.last_error_category` khi bắt lỗi `23505`): [005_error_category_duplicate_target.sql](file:///Users/wter/Downloads/FB_Automation/migrations/005_error_category_duplicate_target.sql) / [005_error_category_duplicate_target.down.sql](file:///Users/wter/Downloads/FB_Automation/migrations/005_error_category_duplicate_target.down.sql)
- Công cụ chạy migration có bảng theo dõi phiên bản (`schema_migrations`): [migrate.mjs](file:///Users/wter/Downloads/FB_Automation/scripts/migrate.mjs)
- Bộ test kiểm chứng ràng buộc schema: [schema-constraints.test.mjs](file:///Users/wter/Downloads/FB_Automation/tests/db/schema-constraints.test.mjs)

---

## 1. Công cụ Migration, Bảo vệ Database Test & Ghim phiên bản `pg`

- **Lựa chọn & Lý do:** Sử dụng **SQL-first Migration Runner** ([scripts/migrate.mjs](file:///Users/wter/Downloads/FB_Automation/scripts/migrate.mjs)) kết hợp bảng `schema_migrations`:
  - Giữ nguyên file `.sql` thuần, **không sửa lại các file migration đã chạy (`001`, `002`, `003`, `004`)** mà bổ sung bằng migration mới (`005`).
  - Công cụ **tự động bọc `BEGIN ... COMMIT`** quanh từng file migration kèm khóa `SELECT pg_advisory_xact_lock(...)` chống chạy trùng, nên trong file `.sql` không chứa `BEGIN`/`COMMIT` thủ công.
  - Kiểm tra `checksum` (SHA-256) của nội dung file `.sql` trong bảng `schema_migrations (version, name, checksum, applied_at, execution_time_ms)` để phát hiện ngay nếu file migration cũ bị sửa đổi.
  - Không dùng `pgcrypto` vì PostgreSQL 13+ đã tích hợp sẵn `gen_random_uuid()` ở core.
- **Ghim phiên bản chính xác driver PostgreSQL:** Ghim cứng **`pg@8.23.1`** (`PINNED_PG_VERSION = '8.23.1'`, không dùng `^` hay `~`).
- **Bảo mật thông tin kết nối:** Runner tích hợp `sanitizeDbError()` tự động che toàn bộ `DATABASE_URL`, chuỗi URI `postgresql://...` và mọi tham số `password`/`secret`/`token` trước khi in hoặc trả lỗi; tuyệt đối không bao giờ in/log `DATABASE_URL` hay mật khẩu.
- **Chốt chặn bảo vệ an toàn cho lệnh `down` và bộ Test:**
  - Lệnh `down` (rollback) và toàn bộ test chỉ được phép chạy trên database có tên kết thúc bằng **`_test`** (mặc định: `fb_automation_test`) và **từ chối tuyệt đối khi `NODE_ENV=production`**.
  - **Hướng dẫn tạo database test trên máy local (nếu chưa có):**
    ```bash
    createdb fb_automation_test
    # Hoặc qua psql:
    psql -d postgres -c "CREATE DATABASE fb_automation_test;"
    ```

---

## 2. Tổng quan 19 Bảng Nghiệp vụ (Schema `public` qua Migration 001, 002, 003, 004 & 005)

| Nhóm | Bảng | Mục đích & Điểm thiết kế cốt lõi |
| :--- | :--- | :--- |
| **1. Người dùng, Session & Phân quyền** | `users` | Lưu tài khoản `admin` và `sub_user`. Bắt buộc `CHECK (email = lower(email))` tại Migration 003 *(lưu ý quan trọng cho DB cũ: do `CHECK` nằm ở `003`, trên DB cũ đã có dữ liệu trước `003`, câu lệnh chuẩn hóa `UPDATE users SET email = lower(btrim(email)) WHERE email <> lower(btrim(email));` và xử lý trùng lặp **bắt buộc phải chạy TRƯỚC Migration 003**; câu `UPDATE` ở `004` không cứu được DB cũ nếu `003` đã fail)*. Khóa tài khoản qua `is_active`; theo dõi đăng nhập sai (`failed_login_attempts`, `last_failed_login_at`, `locked_until`). |
| | `sessions` *(002, 003, 004)* | Lưu phiên đăng nhập bằng băm SHA-256 của token ngẫu nhiên 32-byte (`token_hash` có `CHECK (~ '^[0-9a-f]{64}$')`). Có cả `expires_at` (TTL tuyệt đối) và `last_activity_at` (idle timeout), `revoked_at`, `ip`, `user_agent` (`<= 512` ký tự). CSRF token được dẫn xuất stateless bằng `HMAC-SHA256(CSRF_SERVER_SECRET, session_id)` nên không cần lưu thô. Có `idx_sessions_expires_at`, `idx_sessions_active_user (user_id) WHERE revoked_at IS NULL`, và `idx_sessions_revoked_at (revoked_at) WHERE revoked_at IS NOT NULL` (Migration 004, phục vụ dọn các phiên đã thu hồi quá 7 ngày). |
| | `auth_login_throttles` *(003, 004)* | Theo dõi giới hạn tần suất đăng nhập sai theo cặp `(IP, email_hash)` và theo `IP` trong cửa sổ 15 phút **độc lập hoàn toàn với bảng `users`**. Cột `bucket_key` được nâng lên **`VARCHAR(160)`** ở Migration 004 để chứa đủ tiền tố + địa chỉ IPv6 đầy đủ + SHA-256 hex (64 ký tự). |
| | `user_page_permissions` *(001, 003)* | Gán quyền chi tiết cho từng `sub_user` trên từng `fb_pages`. Từ Migration 003, mọi cờ quyền (`can_create_post`, `can_schedule_post`, `can_publish_now`, `can_view_insights`) đều có **`DEFAULT FALSE`** (Least Privilege). |
| **2. OAuth & Token chính** | `oauth_states` *(001, 003)* | Lưu `state_hash` (`CHECK (~ '^[0-9a-f]{64}$')`) dùng 1 lần (`consumed_at`) gắn với `user_id` của phiên Admin, kèm `idx_oauth_states_all_expires_at` cho job dọn dẹp. |
| | `fb_connected_accounts` | Lưu tài khoản Facebook chính kết nối OAuth (`login_mode = 'business'` kèm `login_config_id` cho `FB_LOGIN_CONFIG_ID`). Token dài hạn (`encrypted_user_token`) mã hóa **AES-256-GCM** kèm `encryption_key_id`, `encryption_iv`, `encryption_auth_tag`. |
| **3. Facebook Pages & Nhóm** | `fb_pages` | Lưu danh sách Page đồng bộ từ `/me/accounts`. Lưu Page Access Token mã hóa AES-256-GCM kèm `encryption_key_id`. Có `is_auto_post_enabled`, `pause_reason` (`'META_ERROR_368'`), `configured_insight_metrics` mặc định mảng rỗng `'{}'`, và `buc_cooldown_until`. |
| | `page_groups`, `page_group_members` | Gom nhóm các Page để đăng bài hàng loạt theo nhóm. |
| **4. Media, Bài đăng, Lịch & Idempotency** | `idempotency_keys` *(002, 003)* | Khóa chính `(user_id, endpoint, key_hash)`. Kiểm tra `key_hash` và `request_hash` đúng 64 ký tự hex (`^[0-9a-f]{64}$`). Có `locked_at`, `locked_until` (hạn in-flight) và `CHECK` đảm bảo `response_body`/`status_code` hoặc cùng `NULL` (đang xử lý) hoặc cùng `NOT NULL` với `status_code` **chỉ thuộc `2xx` (`200..299`) và đúng 5 mã `4xx` nghiệp vụ (`400, 403, 404, 409, 422`)**; các mã khác (`401, 413, 429, 5xx`) tuyệt đối không lưu. |
| | `media_assets` *(001, 003)* | Quản lý ảnh/video: `local_file` (`storage_path` tương đối ngoài `public`) trước, `remote_url` (chống SSRF) sau; `sha256_checksum` có `CHECK (~ '^[0-9a-f]{64}$')`. |
| | `recurring_schedules` *(001, 003)* | Cấu hình lịch đăng lặp lại `daily` / `weekly` theo múi giờ `Asia/Ho_Chi_Minh`. Đã bổ sung cột `is_dry_run BOOLEAN NOT NULL DEFAULT TRUE`. |
| | `posts` | Bài đăng gốc (`text`, `link`, `photo`, `multi_photo`, `video`). Vòng đời: `draft` → `scheduled` → `processing` → `completed` / `partial_failed` / `failed` (`cancelled`). |
| | `post_media` | Bảng nối `posts` và `media_assets` có `sort_order`. |
| | `post_targets` *(001, 003, 005)* | Trạng thái độc lập của từng Page đích. Ràng buộc duy nhất là **`UNIQUE (post_id, page_id, is_dry_run)`** (`uq_post_targets_post_page_dry_run`). Khi đăng thật bài đã từng chạy thử, tạo target mới (`is_dry_run = FALSE`). Nếu Worker chuyển `is_dry_run` `TRUE → FALSE` trên dòng dry-run đang `scheduled` mà đụng lỗi `23505`, Worker rollback transaction lỗi (hoặc dùng `SAVEPOINT`) rồi chạy `UPDATE` riêng hủy chính dòng dry-run đó (`status = 'cancelled', last_error_code = NULL, last_error_category = 'DUPLICATE_REAL_TARGET'`). Có `publishing_heartbeat_at`, `publishing_lease_expires_at` và `needs_reconcile`. |
| **5. Thống kê (Time-series)** | `post_insights_history` | Lưu chuỗi thời gian (`fetched_at`): `reactions_count`, `comments_count`, `shares_count` (từ Post node) và `reach_count` + `raw_insights_payload` + `deprecated_metrics` (từ `/insights`). |
| **6. Webhook & Giám sát** | `webhook_events` *(001, 003, 004)* | Lưu sự kiện Webhook sau khi xác thực `X-Hub-Signature-256` (`delivery_hash` có `CHECK (~ '^[0-9a-f]{64}$')`). Mặc định `expires_at = received_at + 30 days` cho `processed`/`ignored`; khi chuyển sang `failed`, Worker đặt `expires_at = NOW() + INTERVAL '90 days'`, và job `cleanup-expired` xóa theo `expires_at <= NOW()` qua `idx_webhook_events_cleanup_expires` (Migration 004). |
| | `system_alerts` | Lưu cảnh báo vận hành (`REAUTH_REQUIRED`, `PAGE_PAUSED_368`, `PAGE_REVOKED`, `RATE_LIMIT_BUC_80001`, `STUCK_POST_UNCONFIRMED`, `INSIGHT_METRIC_DEPRECATED`). |
| | `audit_logs` *(001, 003)* | Nhật ký thao tác theo `user_id` và `page_id` (metadata đã lọc dữ liệu nhạy cảm, `user_agent <= 512` ký tự). |

---

## 3. Các Ràng buộc Toàn vẹn, Partial Index & Job Dọn dẹp (`cleanup-expired`)

1. **Loại trừ dòng `dry-run` khỏi Partial Index chống trùng & hạn mức ngày (`is_dry_run = FALSE`):**
   - `idx_post_targets_page_content_hash`: `WHERE is_dry_run = FALSE AND status NOT IN ('cancelled', 'failed', 'draft')`.
   - `idx_post_targets_page_published_at`: `WHERE status = 'published' AND is_dry_run = FALSE`.
   - **Quy tắc bắt buộc ở tầng ứng dụng:** Mọi câu truy vấn kiểm tra trùng `content_hash` (kết hợp khóa `pg_advisory_xact_lock`) hoặc đếm quota bài/ngày **bắt buộc phải kèm `AND is_dry_run = FALSE`**.
2. **Không đụng độ giữa Dry-Run và Đăng thật trên `post_targets` & Xử lý lỗi `23505`:**
   - Ràng buộc `uq_post_targets_post_page_dry_run UNIQUE (post_id, page_id, is_dry_run)` cho phép cùng một `(post_id, page_id)` có thể tồn tại bản chạy thử (`is_dry_run = TRUE`) mà không chặn việc tạo/chạy bản đăng thật (`is_dry_run = FALSE`).
   - Khi đăng thật một bài đã chạy thử xong, hệ thống tạo dòng `post_targets` mới (`is_dry_run = FALSE`). Nếu Worker chuyển `is_dry_run` `TRUE → FALSE` trên một dòng dry-run đang `scheduled` và gặp lỗi PostgreSQL `23505` (`unique_violation`), Worker rollback transaction đã lỗi (hoặc `ROLLBACK TO SAVEPOINT`), rồi chạy câu `UPDATE` riêng hủy chính dòng dry-run đó (`status = 'cancelled', last_error_code = NULL, last_error_category = 'DUPLICATE_REAL_TARGET'`) và dừng ngay (không retry mù).
3. **Bảo vệ dữ liệu lịch sử bằng `ON DELETE RESTRICT`:**
   - Toàn bộ chuỗi `fb_connected_accounts → fb_pages → post_targets → post_insights_history` đều dùng `ON DELETE RESTRICT`.
4. **Ràng buộc `chk_post_targets_fb_post_id_dry_run`:**
   - Khi `is_dry_run = TRUE`: bắt buộc `fb_post_id IS NULL`.
   - Khi `is_dry_run = FALSE` và `status = 'published'`: bắt buộc `fb_post_id IS NOT NULL` và không được là chuỗi rỗng (`btrim(fb_post_id) <> ''`).
5. **Cron Job Dọn dẹp Dữ liệu Hết hạn (`cleanup-expired`, chạy mỗi 1 giờ trên `pg-boss`):**
   - Sử dụng các index trên cột `expires_at` / `revoked_at` / `window_started_at` để xóa theo lô (`LIMIT 1000`) tránh giữ lock lâu:
     - `DELETE FROM idempotency_keys WHERE id IN (... WHERE expires_at <= NOW() LIMIT 1000);` (`idx_idempotency_keys_expires_at`)
     - `DELETE FROM sessions WHERE id IN (... WHERE expires_at <= NOW() OR (revoked_at IS NOT NULL AND revoked_at <= NOW() - INTERVAL '7 days') LIMIT 1000);` (`idx_sessions_expires_at`, `idx_sessions_revoked_at`)
     - `DELETE FROM oauth_states WHERE id IN (... WHERE expires_at <= NOW() LIMIT 1000);` (`idx_oauth_states_all_expires_at`)
     - `DELETE FROM auth_login_throttles WHERE bucket_key IN (... WHERE window_started_at <= NOW() - INTERVAL '15 minutes' AND (blocked_until IS NULL OR blocked_until <= NOW()) LIMIT 1000);` (`idx_auth_login_throttles_cleanup`)
     - `DELETE FROM webhook_events WHERE id IN (... WHERE expires_at <= NOW() AND status IN ('processed', 'ignored', 'failed') LIMIT 1000);` (`idx_webhook_events_cleanup_expires`, trong đó `processed`/`ignored` giữ 30 ngày, `failed` giữ 90 ngày).

---

## 4. Quy tắc Xóa Dữ liệu (Hard Delete vs Đánh dấu Trạng thái)

1. **Bài đăng (`posts` & `post_targets`):**
   - **Chỉ xóa cứng (`DELETE` vật lý):** Các bản nháp (`status = 'draft'`) hoặc các bài đã hủy (`status = 'cancelled'`) mà **chưa từng được đăng thật lên Facebook** (`fb_post_id IS NULL` trên toàn bộ `post_targets`) và **chưa phát sinh dữ liệu thống kê** (`post_insights_history`).
   - **Đánh dấu thay vì xóa cứng:** Mọi bài đã đăng thật (`fb_post_id IS NOT NULL`) hoặc đã có dữ liệu trong `post_insights_history` tuyệt đối không được xóa cứng (`ON DELETE RESTRICT`). Khi người dùng hủy lịch, hệ thống chỉ chuyển trạng thái các target chưa chạy sang `status = 'cancelled'`.
2. **Tài khoản kết nối & Page (`fb_connected_accounts`, `fb_pages`):**
   - Không bao giờ xóa cứng (`ON DELETE RESTRICT`). Khi ngắt kết nối hoặc Page bị gỡ quyền, chỉ đổi trạng thái (`status = 'revoked'`, `token_status = 'revoked'`, `is_auto_post_enabled = FALSE`).
3. **Người dùng (`users`):**
   - Không xóa cứng tài khoản người dùng (`posts.author_id` dùng `ON DELETE RESTRICT`). Khi khóa tài khoản bằng `is_active = FALSE` (hoặc khi đổi mật khẩu), hệ thống **tự động thu hồi toàn bộ phiên đăng nhập** (`UPDATE sessions SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL`). Admin bị chặn tự khóa hoặc tự hạ quyền chính mình.
