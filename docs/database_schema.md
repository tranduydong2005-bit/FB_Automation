# [Bước b] Thiết kế Schema Database (PostgreSQL Migration) & Giải thích

Tài liệu này mô tả chi tiết schema cơ sở dữ liệu PostgreSQL (đã kiểm thử thực tế trên PostgreSQL 17 tại database `fb_automation`), bám sát kiến trúc tại [architecture.md](file:///Users/wter/Downloads/FB_Automation/docs/architecture.md).

File migration chính thức:
- Up migration: [001_initial_schema.sql](file:///Users/wter/Downloads/FB_Automation/migrations/001_initial_schema.sql)
- Down migration (rollback): [001_initial_schema.down.sql](file:///Users/wter/Downloads/FB_Automation/migrations/001_initial_schema.down.sql)

---

## 1. Tổng quan 16 bảng nghiệp vụ (Schema `public`)

> **Lưu ý về `pg-boss@12.38.2`:** Khi khởi tạo, `pg-boss` tự động tạo và quản lý các bảng hàng đợi trong schema riêng `pgboss` trên cùng PostgreSQL database, giúp tách biệt bảng hàng đợi với 16 bảng nghiệp vụ ở schema `public` nhưng vẫn dùng chung DB transaction (ACID).

| Nhóm | Bảng | Mục đích & Điểm thiết kế cốt lõi |
| :--- | :--- | :--- |
| **1. Người dùng & Phân quyền** | `users` | Lưu tài khoản `admin` và `sub_user` (người dùng phụ do Admin cấp). |
| | `user_page_permissions` | Gán quyền chi tiết (`can_create_post`, `can_schedule_post`, `can_publish_now`, `can_view_insights`) cho từng `sub_user` trên từng `fb_pages`. `admin` mặc định thấy mọi Page. |
| **2. OAuth & Token chính** | `oauth_states` | Lưu `state_hash` (SHA-256) dùng 1 lần (`consumed_at`) kèm hạn `expires_at` để chống CSRF khi OAuth Facebook Login. |
| | `fb_connected_accounts` | Lưu tài khoản Facebook chính kết nối OAuth. Token dài hạn (`encrypted_user_token`) được mã hóa **AES-256-GCM** kèm `encryption_key_id`, `encryption_iv` (12 bytes), `encryption_auth_tag` (16 bytes) phục vụ xoay vòng khóa (Key Rotation). Hỗ trợ cả `login_mode = 'standard'` và `'business'` (`login_config_id`). Theo dõi `token_status` (`valid`, `expiring_soon`, `reauth_required`, `revoked`) và `reauth_instructions`. |
| **3. Facebook Pages & Nhóm** | `fb_pages` | Lưu danh sách Page đồng bộ từ `/me/accounts` (`fb_page_id`, `page_name`, `category`, `tasks`). Lưu Page Access Token mã hóa AES-256-GCM kèm `encryption_key_id`. Có cờ `is_auto_post_enabled`, `pause_reason` (đặc biệt `'META_ERROR_368'`), cấu hình riêng (`max_posts_per_day`, `min_interval_seconds`, `allowed_time_windows`, `template_variables`, `configured_insight_metrics`) và `buc_cooldown_until` (cho mã lỗi 80001 / rate limit). |
| | `page_groups`, `page_group_members` | Gom nhóm các Page để đăng bài hàng loạt theo nhóm. |
| **4. Media, Bài đăng & Lịch** | `media_assets` | Quản lý ảnh/video. Ưu tiên `source_type = 'local_file'` (`storage_path` từ `multer`) trước, hỗ trợ `'remote_url'` (`remote_url`) sau. Lưu `sha256_checksum` để tính `content_hash`. |
| | `recurring_schedules` | Cấu hình lịch đăng lặp lại `daily` / `weekly` theo múi giờ `Asia/Ho_Chi_Minh`, lưu `next_run_at` cho cron job quét. |
| | `posts` | Bài đăng gốc (`text`, `link`, `photo`, `multi_photo`, `video`). Trạng thái chuẩn: `draft` → `scheduled` → `processing` → `completed` / `partial_failed` / `failed` (hoặc `cancelled`). |
| | `post_media` | Bảng nối `posts` và `media_assets` có `sort_order` (phục vụ đăng nhiều ảnh đúng thứ tự). |
| | `post_targets` | Trạng thái độc lập của từng Page đích (`draft`, `scheduled`, `scheduled_on_fb`, `publishing`, `published`, `failed_retryable`, `failed`, `cancelled`). Hỗ trợ biến thể nội dung (`variant_message`, `rendered_message`), chống trùng (`content_hash`), `idempotency_key`, chế độ `is_dry_run` + `dry_run_payload`, phân loại lỗi (`last_error_code`, `last_error_category`), và đối soát bài kẹt (`publishing_started_at`, `reconcile_status`). |
| **5. Thống kê (Time-series)** | `post_insights_history` | Lưu chuỗi thời gian (`fetched_at`): `reactions_count`, `comments_count`, `shares_count` (từ Post node) và `reach_count` + `raw_insights_payload` (từ `/insights`), kèm `deprecated_metrics` nếu Meta đổi tên/ngừng hỗ trợ metric. |
| **6. Webhook & Giám sát** | `webhook_events` | Lưu sự kiện Webhook sau khi xác thực `X-Hub-Signature-256` (`delivery_hash` chống trùng lặp, xử lý bất đồng bộ qua worker). |
| | `system_alerts` | Lưu cảnh báo vận hành (`REAUTH_REQUIRED`, `PAGE_PAUSED_368`, `PAGE_REVOKED`, `RATE_LIMIT_BUC_80001`, `STUCK_POST_UNCONFIRMED`, `INSIGHT_METRIC_DEPRECATED`) kèm `action_instructions`. |
| | `audit_logs` | Nhật ký thao tác theo `user_id` và `page_id` (trường `metadata` bắt buộc đi qua bộ lọc che dữ liệu nhạy cảm trước khi lưu). |

---

## 2. Các Index & Ràng buộc Quan trọng

1. **Chống trùng lặp nội dung (`idx_post_targets_page_content_hash`):**
   Partial index trên `(page_id, content_hash, created_at DESC) WHERE status NOT IN ('cancelled', 'failed', 'draft')` giúp kiểm tra tức thời xem cùng một Page đã đăng/lên lịch nội dung trùng `content_hash` trong cửa sổ thời gian (`dedup_window_hours`) hay chưa.
2. **Kiểm tra hạn mức bài/ngày & giãn cách (`idx_post_targets_page_published_at`):**
   Partial index trên `(page_id, published_at DESC) WHERE status = 'published'` giúp Worker đếm nhanh số bài đã đăng trong ngày (theo múi giờ `Asia/Ho_Chi_Minh`) so với `fb_pages.max_posts_per_day`.
3. **Quét bài kẹt `publishing` (`idx_post_targets_stuck_publishing`):**
   Partial index trên `(publishing_started_at, updated_at) WHERE status = 'publishing'` tối ưu cho cron job `stuck-publishing-reconcile` chạy mỗi 5 phút để phát hiện bài bị kẹt khi Worker sập giữa chừng và đối soát qua `/{page-id}/published_posts` hoặc `/{page-id}/scheduled_posts`.
4. **Ràng buộc nguồn Media (`chk_media_source_location`):**
   Đảm bảo ở cấp DB: nếu `source_type = 'local_file'` thì bắt buộc có `storage_path`, nếu `source_type = 'remote_url'` thì bắt buộc có `remote_url`.
