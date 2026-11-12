# [Bước b] Thiết kế Schema Database (PostgreSQL Migration) & Giải thích

Tài liệu này mô tả chi tiết schema cơ sở dữ liệu PostgreSQL (đã kiểm thử thực tế trên PostgreSQL 17 tại database `fb_automation`), bám sát kiến trúc tại [architecture.md](file:///Users/wter/Downloads/FB_Automation/docs/architecture.md) và đã cập nhật đầy đủ theo review kỹ thuật.

Các file thuộc Bước (b):
- Up migration: [001_initial_schema.sql](file:///Users/wter/Downloads/FB_Automation/migrations/001_initial_schema.sql)
- Down migration (rollback): [001_initial_schema.down.sql](file:///Users/wter/Downloads/FB_Automation/migrations/001_initial_schema.down.sql)
- Công cụ chạy migration có bảng theo dõi phiên bản (`schema_migrations`): [migrate.mjs](file:///Users/wter/Downloads/FB_Automation/scripts/migrate.mjs)
- Bộ test kiểm chứng ràng buộc schema: [schema-constraints.test.mjs](file:///Users/wter/Downloads/FB_Automation/tests/db/schema-constraints.test.mjs)

---

## 1. Công cụ Migration & Theo dõi Phiên bản (`schema_migrations`)

- **Lựa chọn & Lý do:** Sử dụng **SQL-first Migration Runner** ([scripts/migrate.mjs](file:///Users/wter/Downloads/FB_Automation/scripts/migrate.mjs)) kết hợp bảng `schema_migrations`:
  - Giữ nguyên file `.sql` thuần cho phép tận dụng toàn bộ tính năng đặc thù của PostgreSQL (partial index nhiều điều kiện, `CHECK` phức tạp, trigger `plpgsql`) mà không bị giới hạn bởi DSL của ORM/query builder.
  - Công cụ **tự động bọc `BEGIN ... COMMIT`** quanh từng file migration kèm khóa `SELECT pg_advisory_xact_lock(...)` chống chạy trùng, nên trong file `.sql` không cần (và bị chặn nếu có) `BEGIN`/`COMMIT` thủ công.
  - Lưu `checksum` (SHA-256) của nội dung file `.sql` vào bảng `schema_migrations (version, name, checksum, applied_at, execution_time_ms)` để phát hiện ngay nếu file migration đã chạy bị sửa đổi ngoài ý muốn.
  - Không dùng `pgcrypto` vì PostgreSQL 13+ đã tích hợp sẵn `gen_random_uuid()` ở core và việc mã hóa `AES-256-GCM` / băm `SHA-256` thực hiện ở tầng Node.js (`node:crypto`).

---

## 2. Tổng quan 16 Bảng Nghiệp vụ (Schema `public`)

| Nhóm | Bảng | Mục đích & Điểm thiết kế cốt lõi |
| :--- | :--- | :--- |
| **1. Người dùng & Phân quyền** | `users` | Lưu tài khoản `admin` và `sub_user` (người dùng phụ do Admin cấp). |
| | `user_page_permissions` | Gán quyền chi tiết (`can_create_post`, `can_schedule_post`, `can_publish_now`, `can_view_insights`) cho từng `sub_user` trên từng `fb_pages`. `admin` mặc định thấy mọi Page. |
| **2. OAuth & Token chính** | `oauth_states` | Lưu `state_hash` (SHA-256) dùng 1 lần (`consumed_at`) kèm hạn `expires_at` chống CSRF. Mặc định `login_mode = 'business'`. |
| | `fb_connected_accounts` | Lưu tài khoản Facebook chính kết nối OAuth (`login_mode = 'business'` kèm `login_config_id` cho `FB_LOGIN_CONFIG_ID`). Token dài hạn (`encrypted_user_token`) mã hóa **AES-256-GCM** kèm `encryption_key_id`, `encryption_iv`, `encryption_auth_tag`. Theo dõi `token_status` và `reauth_instructions`. |
| **3. Facebook Pages & Nhóm** | `fb_pages` | Lưu danh sách Page đồng bộ từ `/me/accounts`. Lưu Page Access Token mã hóa AES-256-GCM kèm `encryption_key_id`. Có `is_auto_post_enabled`, `pause_reason` (`'META_ERROR_368'`), `configured_insight_metrics` mặc định mảng rỗng `'{}'`, và `buc_cooldown_until` (cho mã lỗi 80001 / rate limit). |
| | `page_groups`, `page_group_members` | Gom nhóm các Page để đăng bài hàng loạt theo nhóm. |
| **4. Media, Bài đăng & Lịch** | `media_assets` | Quản lý ảnh/video: `local_file` (`storage_path` từ `multer`) trước, `remote_url` sau; lưu `sha256_checksum`. |
| | `recurring_schedules` | Cấu hình lịch đăng lặp lại `daily` / `weekly` theo múi giờ `Asia/Ho_Chi_Minh`. |
| | `posts` | Bài đăng gốc (`text`, `link`, `photo`, `multi_photo`, `video`). Vòng đời: `draft` → `scheduled` → `processing` → `completed` / `partial_failed` / `failed` (`cancelled`). |
| | `post_media` | Bảng nối `posts` và `media_assets` có `sort_order`. |
| | `post_targets` | Trạng thái độc lập của từng Page đích. Hỗ trợ biến thể nội dung, chống trùng (`content_hash`), `idempotency_key`, `is_dry_run` + `dry_run_payload`, phân loại lỗi, và đối soát bài kẹt (`publishing_started_at`, `reconcile_status`). |
| **5. Thống kê (Time-series)** | `post_insights_history` | Lưu chuỗi thời gian (`fetched_at`): `reactions_count`, `comments_count`, `shares_count` (từ Post node) và `reach_count` + `raw_insights_payload` + `deprecated_metrics` (từ `/insights`). |
| **6. Webhook & Giám sát** | `webhook_events` | Lưu sự kiện Webhook sau khi xác thực `X-Hub-Signature-256` (`delivery_hash` chống trùng lặp). |
| | `system_alerts` | Lưu cảnh báo vận hành (`REAUTH_REQUIRED`, `PAGE_PAUSED_368`, `PAGE_REVOKED`, `RATE_LIMIT_BUC_80001`, `STUCK_POST_UNCONFIRMED`, `INSIGHT_METRIC_DEPRECATED`). |
| | `audit_logs` | Nhật ký thao tác theo `user_id` và `page_id` (đã lọc dữ liệu nhạy cảm). |

---

## 3. Các Ràng buộc Toàn vẹn & Partial Index Trọng yếu (Đã kiểm chứng bằng Test)

1. **Loại trừ dòng `dry-run` khỏi Partial Index chống trùng & hạn mức ngày (`is_dry_run = FALSE`):**
   - `idx_post_targets_page_content_hash`: `WHERE is_dry_run = FALSE AND status NOT IN ('cancelled', 'failed', 'draft')`.
   - `idx_post_targets_page_published_at`: `WHERE status = 'published' AND is_dry_run = FALSE`.
   - **Quy tắc bắt buộc ở tầng ứng dụng:** Mọi câu truy vấn kiểm tra trùng `content_hash` hoặc đếm số bài đăng trong ngày (`max_posts_per_day`, `min_interval_seconds`) **bắt buộc phải kèm `AND is_dry_run = FALSE`** để khớp với partial index và không để các lần chạy thử chặn nhầm bài đăng thật.
2. **Bảo vệ dữ liệu lịch sử bằng `ON DELETE RESTRICT`:**
   - Toàn bộ chuỗi `fb_connected_accounts → fb_pages → post_targets → post_insights_history` đều dùng `ON DELETE RESTRICT`.
   - Khi ngắt kết nối tài khoản hoặc Page bị thu hồi quyền, hệ thống **chỉ đổi trạng thái** (`status = 'revoked'`, `token_status = 'revoked'`, `is_auto_post_enabled = FALSE`), tuyệt đối không xóa mất lịch sử bài đăng và thống kê.
3. **Ràng buộc `chk_post_targets_fb_post_id_dry_run`:**
   - Khi `is_dry_run = TRUE`: bắt buộc `fb_post_id IS NULL`.
   - Khi `is_dry_run = FALSE` và `status = 'published'`: bắt buộc `fb_post_id IS NOT NULL` và không được là chuỗi rỗng (`btrim(fb_post_id) <> ''`).
