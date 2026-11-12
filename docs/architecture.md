# **\[Bước a\] Kiến trúc Tổng thể & Sơ đồ Luồng — Hệ thống Quản lý Facebook Page & Đăng bài Tự động**

**Vai trò:** Senior Backend Engineer & QA Lead  
**Phạm vi tài liệu:** Thiết kế kiến trúc tổng thể, lựa chọn công nghệ hàng đợi (`pg-boss` ghim phiên bản `12.38.2`), kiểm tra chính sách chính thức từ [Meta for Developers](https://developers.facebook.com/documentation/pages-api), và sơ đồ luồng chi tiết cho toàn bộ 8 nhóm chức năng (đã cập nhật theo review kỹ thuật).

# **1\. Kiểm tra Phiên bản Facebook Graph API & Chính sách Quyền của Meta**

Dưới đây là kết quả rà soát từ tài liệu chính thức của Meta (`developers.facebook.com`), kèm các điểm cần đối chiếu trực tiếp trên App của bạn:

## **1.1. Phiên bản Graph API (API Versioning)**

* **Phiên bản tham chiếu chính thức:** Tài liệu tham chiếu chính thức của Meta hiện ghi nhận đến phiên bản `v27.0` ([Graph API Reference v27.0: Post](https://developers.facebook.com/docs/graph-api/reference/post/), [Graph API Reference v27.0: Page Insights](https://developers.facebook.com/docs/graph-api/reference/page/insights/)).  
* **Khuyến nghị thiết kế:** Không hard-code phiên bản trong mã nguồn. Toàn bộ đường dẫn gọi tới `https://graph.facebook.com/<GRAPH_API_VERSION>/...` và `https://graph.facebook.com/<GRAPH_API_VERSION>/...` sẽ đọc từ biến môi trường `GRAPH_API_VERSION`.  
* **Điểm chưa xác minh tự động:** Phiên bản mặc định đang gán cho App cụ thể của bạn và phiên bản tối thiểu được phép gọi **cần kiểm tra trong App Dashboard** (mục *Settings \> Advanced \> Upgrade API Version*) để điền chính xác vào `.env`.

## **1.2. Chính sách Quyền (Permissions), Page Tasks & Chế độ Development**

Theo tài liệu chính thức [Facebook Pages API](https://developers.facebook.com/documentation/pages-api), [Pages API Posts](https://developers.facebook.com/documentation/pages-api/posts), [Manage a Page](https://developers.facebook.com/documentation/pages-api/manage-pages), [Get Page Insights](https://developers.facebook.com/documentation/pages-api/platforminsights/page) và [Permissions Reference](https://developers.facebook.com/documentation/development/permissions):

| Nhóm Chức năng | Quyền Graph API (Scopes) | Yêu cầu Page Task / Ghi chú Chính sách |
| :---- | :---- | :---- |
| Đồng bộ danh sách Page (`/me/accounts`) | `pages_show_list` ([Facebook Pages API](https://developers.facebook.com/documentation/pages-api)) | Hiển thị danh sách Page mà tài khoản quản lý. |
| Quản lý tài sản trong Business Manager (nếu có) | `business_management` ([Permissions Reference](https://developers.facebook.com/documentation/development/permissions)) | Cần thiết nếu Page thuộc Business Portfolio / Business Manager hoặc dùng [Facebook Login for Business](https://developers.facebook.com/documentation/facebook-login/facebook-login-for-business). |
| Đăng bài Text, Link, Ảnh (1 ảnh & nhiều ảnh) | `pages_manage_posts`, `pages_read_engagement` ([Pages API Posts](https://developers.facebook.com/documentation/pages-api/posts)) | Tài khoản kết nối OAuth phải có quyền đăng nội dung (`CREATE_CONTENT` / `MANAGE`) trên Page. |
| Đăng Video lên Page | `publish_video`, `pages_manage_posts`, `pages_read_engagement` ([Manage a Page](https://developers.facebook.com/documentation/pages-api/manage-pages)) | Sử dụng host `graph.facebook.com` cho upload video. |
| Đọc Reactions, Comments, Shares & Thống kê Insights | `pages_read_engagement`, `pages_read_user_content`, `read_insights` ([Get Page Insights](https://developers.facebook.com/documentation/pages-api/platforminsights/page)) | Yêu cầu tài khoản kết nối phải có quyền thực hiện task `ANALYZE` trên Page ([Page Insights Reference](https://developers.facebook.com/docs/graph-api/reference/page/insights/)). |
| Nhận Webhook (Feed / Comment) | `pages_manage_metadata`, `pages_read_engagement`, `pages_read_user_content` ([Create an App with Meta](https://developers.facebook.com/documentation/development/create-an-app)) | Cần đăng ký Page với App qua `POST /{page-id}/subscribed_apps`. |

* **Các lưu ý quan trọng về chính sách & vận hành:**  
  1. **Thay đổi metric Page Insights từ 15/06/2026:** Theo thông báo chính thức trên [Get Page Insights](https://developers.facebook.com/documentation/pages-api/platforminsights/page) và [Page Insights Reference](https://developers.facebook.com/docs/graph-api/reference/insights/), kể từ ngày 15/06/2026 một số metric Page Insights đã bị ngừng hỗ trợ (deprecated) trên mọi phiên bản Graph API và sẽ trả về lỗi `invalid metric` nếu gọi vào. Danh sách metric khả dụng thực tế cho loại Page của bạn **cần kiểm tra trong App Dashboard** / Graph API Explorer khi test ở Bước (h). Hệ thống sẽ cấu hình danh sách metric động và tách riêng truy vấn `reactions`, `comments`, `shares` khỏi truy vấn `/insights`.  
  2. **Chế độ Development Mode & Webhook:** Theo [Features Reference](https://developers.facebook.com/documentation/development/features-reference), ở chế độ Development các quyền hoạt động với tài khoản có vai trò trong App (Admin/Developer/Tester). Phạm vi nhận sự kiện Webhook từ người dùng bên ngoài App khi chưa qua App Review **cần kiểm tra trong App Dashboard** và thử nghiệm trực tiếp trên Page thử.  
  3. **Chế độ Facebook Login:** Hệ thống hỗ trợ cấu hình qua biến môi trường `FB_LOGIN_MODE` để chạy **Facebook Login chuẩn** (truyền `scope`) hoặc [Facebook Login for Business](https://developers.facebook.com/documentation/facebook-login/facebook-login-for-business) (truyền `config_id`).

# **2\. Stack Công nghệ & Hàng đợi Job (Đã chốt `pg-boss@12.38.2`)**

Theo quyết định đã chốt, hệ thống sử dụng **Node.js \+ Express \+ PostgreSQL \+ `pg-boss` (ghim phiên bản `12.38.2`)**:

* **Ghim phiên bản & Runtime:** Sử dụng chính xác **`pg-boss@12.38.2`** ([timgit/pg-boss Releases](https://github.com/timgit/pg-boss/releases)). Lưu ý `pg-boss` v12 sử dụng chuẩn **ESM-only** (khuyến nghị Node.js 22.12+ hoặc project Node.js chạy `"type": "module"`).  
* **Lý do kỹ thuật:**  
  * Sử dụng cơ chế `SKIP LOCKED` ngay trên PostgreSQL ([timgit/pg-boss](https://github.com/timgit/pg-boss)), loại bỏ hoàn toàn việc phải cài đặt và vận hành thêm Redis.  
  * Cho phép cập nhật trạng thái bảng `post_targets` và đẩy job vào hàng đợi trong **cùng một database transaction (ACID)**, tránh lệch trạng thái giữa DB và Queue.  
  * Hỗ trợ sẵn `startAfter` (hẹn giờ), `schedule()` theo Cron (hỗ trợ `tz: 'Asia/Ho_Chi_Minh'`), `singletonKey` (giảm thiểu chạy trùng job), và `retryBackoff`.  
* **Lưu trữ Media:** Ưu tiên **upload file local lên server trước** (qua `multer` lưu vào thư mục media quản lý nội bộ có kiểm tra MIME/kích thước), và hỗ trợ bổ sung **URL file có sẵn** sau.

# **3\. Kiến trúc Tổng thể Hệ thống (High-Level Architecture)**

Hệ thống thiết kế theo mô hình **Modular Monolith \+ Background Worker** chạy trên cùng cơ sở dữ liệu PostgreSQL.

```
+-----------------------------------------------------------------------------------+
|                        CLIENT / NGƯỜI DÙNG (Admin & Sub-users)                    |
+-----------------------------------------+-----------------------------------------+
                                          | HTTPS (Cookie __Host- + CSRF / Bearer 32B)
                                          v
+-----------------------------------------------------------------------------------+
|                          EXPRESS API SERVER (Node.js ESM)                         |
|                                                                                   |
|  +-----------------------+  +-----------------------+  +-----------------------+  |
|  | 1. Auth & RBAC Layer  |  | 2. Input Validation   |  | 3. Audit & Masking    |  |
|  | - Opaque Session (32B)|  | - Zod Strict Schemas  |  | - Log theo User/Page  |  |
|  | - Admin vs Sub-user   |  | - Chống trùng nội dung|  | - Cấm log URL/header  |  |
|  |   Page Guard          |  | - Upload Local / URL  |  |   chứa token/secret   |  |
|  +-----------------------+  +-----------------------+  +-----------------------+  |
|                                                                                   |
|  +-----------------------------------------------------------------------------+  |
|  |                           CORE DOMAIN MODULES                               |  |
|  | - OAuth & Page Sync (+ Reauth)   - Post, Media Upload & Schedule (CRUD)     |  |
|  | - Bulk Dispatch & Variants       - Insights Collector                       |  |
|  | - Webhook Receiver (Raw Body + Decode Hex + HMAC-SHA256 timingSafeEqual)    |  |
|  +-----------------------------------------------------------------------------+  |
+-------------------+-------------------------------------------+-------------------+
                    | Cùng DB Transaction                       |
                    v                                           v
+---------------------------------------+   +---------------------------------------+
|      POSTGRESQL DATABASE              |   |    PG-BOSS@12.38.2 (Trên PostgreSQL)  |
| - users, sessions, user_page_perms    |   | - page-sync-check (Cron 6h)           |
| - idempotency_keys, login_throttles   |   | - post-publish-page (singletonKey)    |
| - fb_connected_accounts (AES-256-GCM) |   | - stuck-publishing-reconcile (Cron 5m)|
| - fb_pages (AES-256-GCM + key_id)     |   | - recurring-schedule-tick (Cron 1m)   |
| - posts, post_media, post_targets     |   | - page-insights-collect               |
| - post_insights_history, audit_logs   |   | - webhook-event-process               |
| - oauth_states, webhook_events        |   | - cleanup-expired (Cron 1h)           |
+---------------------------------------+   +-------------------+-------------------+
                    ^                                           | Poll (SKIP LOCKED)
                    | Cập nhật trạng thái & đối soát            v
+-------------------+---------------------------------------------------------------+
|                          BACKGROUND WORKER PROCESS                                |
|                                                                                   |
|  +----------------------------+  +---------------------------------------------+  |
|  | Rate Limiter & Staggering  |  | Idempotency, Reconcile & Dry-Run Engine     |  |
|  | - Check quota ngày/Page    |  | - Lock state trước khi gọi API              |  |
|  | - Check khung giờ cho phép |  | - Reconcile bài kẹt `publishing` (worker sập| 
|  | - Tạm dừng Page nếu 368    |  | - DRY_RUN=true: giả lập response & log      |
|  +----------------------------+  +---------------------------------------------+  |
|  +-----------------------------------------------------------------------------+  |
|  |               GRAPH API CLIENT (SECURE) & ERROR CLASSIFIER                  |  |
|  | - Header `Authorization: Bearer <TOKEN>` (KHÔNG đưa token/secret lên URL)   |  |
|  | - Tự động đính kèm `appsecret_proof = HMAC-SHA256(token, <APP_SECRET>)`     |  |
|  | - Phân loại lỗi: 190 (Token) | 80001,4,17,32,613 (BUC/Rate) | 368 (Pause)   |  |
|  +-----------------------------------------------------------------------------+  |
+-----------------------------------------+-----------------------------------------+
                                          | HTTPS (Chỉ gọi khi DRY_RUN=false)
                                          v
+-----------------------------------------------------------------------------------+
|                        META / FACEBOOK GRAPH API SERVER                           |
| - https://graph.facebook.com/<GRAPH_API_VERSION>/...                              |
| - https://graph.facebook.com/<GRAPH_API_VERSION>/...                        |
+-----------------------------------------------------------------------------------+
```

# **4\. Sơ đồ Luồng Chi tiết cho Từng Nhóm Chức năng (Flow Diagrams)**

## **4.1. Luồng 1: OAuth, Bảo mật Token (`key_id`, `appsecret_proof`), Đồng bộ Page & Reauth**

Tuân thủ [Login Security](https://developers.facebook.com/documentation/facebook-login/security), [Secure Requests with appsecret\_proof](https://developers.facebook.com/docs/graph-api/guides/secure-requests/) và [Session Info / Token Debugging](https://developers.facebook.com/documentation/facebook-login/guides/access-tokens/get-session-info):

* **Quy tắc bảo mật gọi Graph API (Bắt buộc toàn hệ thống):**  
  * **Tuyệt đối không đưa `<APP_SECRET>`, `client_secret` hay chuỗi `<APP_ID>|<APP_SECRET>` vào query string của URL.**  
  * Mọi lời gọi Graph API dùng token đều truyền qua HTTP Header **`Authorization: Bearer <TOKEN>`**. Riêng bước đổi `code` hoặc `fb_exchange_token` tại `/oauth/access_token` (nếu Meta yêu cầu `client_secret`), gửi qua **HTTP `POST` `application/x-www-form-urlencoded` trong request body**, không gắn lên URL.  
  * Mọi lời gọi Graph API từ server đều tự động đính kèm tham số **`appsecret_proof`** (`HMAC-SHA256(access_token, <APP_SECRET>)`).  
  * **Cấm log URL chứa token:** Logger hệ thống tự động lọc/che mọi URL query parameter hoặc header nhạy cảm (`access_token`, `client_secret`, `fb_exchange_token`, `authorization`, `appsecret_proof`) trước khi ghi file hoặc lưu DB.  
* **Mã hóa AES-256-GCM kèm `key_id`:**  
  * Mỗi token (`<USER_TOKEN>`, `<PAGE_TOKEN>`) khi lưu vào DB đều đi kèm **`encryption_key_id`** (ví dụ `key_v1`), `iv` ngẫu nhiên (12 bytes) và `auth_tag` (16 bytes). Thiết kế này cho phép xoay vòng khóa mã hóa (Key Rotation) trong `.env` (`ENCRYPTION_KEYS_JSON`) mà vẫn giải mã được các token cũ đang lưu.

```
[Admin] ---> Bấm "Kết nối Facebook" (GET /api/v1/oauth/facebook/url)
  |           (Đọc chế độ từ cấu hình server FB_LOGIN_MODE / FB_LOGIN_CONFIG_ID, không nhận từ client)
  v
[Facebook OAuth] ---> Redirect về GET /api/v1/oauth/facebook/callback
  |                   + Nhánh lỗi (error / error_code / error_reason): consume state, ghi audit_logs & trả lỗi rõ ràng
  |                   + Nhánh thành công (`code` + `state`): consume `state` nguyên tử gắn đúng `user_id` của phiên Admin
  v
[OAuth Service]
  |-- 1. POST /oauth/access_token (body: client_id=<APP_ID>, client_secret=<APP_SECRET>, code=...)
  |      -> Nhận Short-Lived User Token
  |-- 2. POST /oauth/access_token (body: grant_type=fb_exchange_token, fb_exchange_token=...)
  |      -> Nhận Long-Lived User Token
  |-- 3. GET /debug_token (Header: Authorization: Bearer <APP_ACCESS_TOKEN_OR_USER_TOKEN>,
  |      tạo App Access Token trong RAM, không gắn secret vào URL query)
  |-- 4. Mã hóa Long-Lived User Token bằng AES-256-GCM (lưu kèm `key_id`, `iv`, `auth_tag`)
  |-- 5. Chạy `syncAllPages()` (lặp qua `paging.next` của GET /me/accounts):
  |      + Mã hóa từng `<PAGE_TOKEN>` kèm `key_id` -> Upsert vào `fb_pages` (`status='active'`)
  |      + Page không còn trong `/me/accounts` -> `status='revoked'`, tắt auto-post, ghi cảnh báo
  v
[Quy trình Reauth (Kết nối lại khi `token_status = 'reauth_required'`)]
  |-- Khi job `page-sync-check` (6h/lần) hoặc Worker phát hiện lỗi `190` / sắp hết hạn < 7 ngày:
  |     1. Đánh dấu `token_status = 'reauth_required'` và tắt tạm auto-post các Page phụ thuộc.
  |     2. Hiển thị cảnh báo trên Dashboard cho Admin.
  |     3. Admin bấm "Kết nối lại Facebook" -> thực hiện lại luồng OAuth ở trên -> cập nhật
  |        `<USER_TOKEN>` mới -> tự động gọi `syncAllPages()` làm mới toàn bộ `<PAGE_TOKEN>`
  |        -> Khôi phục `token_status = 'valid'` (riêng các Page đang bị khóa do lỗi `368` vẫn
  |        giữ nguyên trạng thái paused để Admin tự kiểm tra và mở lại thủ công qua `/resume`).
```

## **4.2. Luồng 2: Vòng đời Bài đăng, Đa phương tiện (Local File trước, URL sau) & Chống trùng lặp**

* **Nguồn Media:** Hỗ trợ ưu tiên upload file ảnh/video trực tiếp từ máy lên server (`POST /api/v1/media/upload` dùng `multer`, chạy sau middleware Auth/CSRF/Rate-Limit, kiểm tra magic bytes/dung lượng, lưu đường dẫn tương đối ngoài thư mục `public`), sau đó Worker đọc stream đẩy lên Facebook; đồng thời hỗ trợ bổ sung URL (`POST /api/v1/media/from-url` có chống SSRF, chặn IP nội bộ sau DNS resolve, tắt redirect, giới hạn dung lượng/timeout và kiểm tra magic bytes).  
* **Chống trùng lặp nội dung (`content_hash`):** Chuẩn hóa text \+ danh sách media/link, băm SHA-256 (64 ký tự hex). Khi kiểm tra và tạo target cho một Page, hệ thống lấy khóa `pg_advisory_xact_lock(hashtext(page_id::text || ':' || content_hash))` trong transaction để chống race condition hai request song song tạo trùng nội dung trên cùng Page.  
* **Luồng gọi Graph API (khi `effective_dry_run = false`, luôn dùng Header `Authorization: Bearer <PAGE_TOKEN>` \+ `appsecret_proof`):**  
  1. Text / Link: `POST /{page-id}/feed` ([Pages API Posts](https://developers.facebook.com/documentation/pages-api/posts)).  
  2. 1 Ảnh: `POST /{page-id}/photos` (multipart file stream từ file local hoặc `url`).  
  3. Nhiều Ảnh: Upload từng ảnh với `published=false` lấy `media_fbid`, sau đó `POST /{page-id}/feed` kèm `attached_media`.  
  4. Video: `POST https://graph-video.facebook.com/<GRAPH_API_VERSION>/{page-id}/videos` ([Manage a Page](https://developers.facebook.com/documentation/pages-api/manage-pages)).

## **4.3. Luồng 3: Lên lịch (Internal Queue, Native `scheduled_publish_time` & Hủy/Sửa bài hẹn)**

* **Múi giờ:** Người dùng nhập giờ theo `Asia/Ho_Chi_Minh` (UTC+7), hệ thống quy đổi sang UTC (`TIMESTAMPTZ`) khi lưu DB và kiểm tra `allowed_time_windows` của Page (hỗ trợ cả khung giờ qua đêm như `22:00 -> 02:00`).  
* **Hai chế độ lên lịch:**  
  * **Chế độ A — Internal Queue Scheduler (Mặc định):** Lưu `post_targets` ở trạng thái `scheduled` và đẩy job vào `pg-boss` với `startAfter` và `singletonKey = target_id`. Dùng cho đăng ngay, hẹn giờ linh hoạt, lặp lại hằng ngày/tuần (qua cron `recurring-schedule-tick`), và đăng hàng loạt có giãn cách.  
  * **Chế độ B — Facebook Native `scheduled_publish_time` (Tùy chọn):** Gửi lên Facebook với `published=false` và `scheduled_publish_time=<unix_ts>` (trong khoảng 10 phút đến 30 ngày), lưu lại `fb_post_id` trả về và trạng thái `scheduled_on_fb`. Các bài `scheduled_on_fb` được tính vào quota ngày tương ứng với ngày `fb_scheduled_publish_time` (theo `Asia/Ho_Chi_Minh`), và được chuyển sang `published` thông qua sự kiện Webhook `feed` hoặc job đối soát định kỳ khi thời điểm `fb_scheduled_publish_time <= NOW()`.  
* **Luồng Hủy / Sửa bài hẹn bằng Facebook:**  
  * Theo tài liệu [Open Graph Page Scheduled Posts](https://developers.facebook.com/docs/graph-api/reference/page/scheduled_posts/), edge `/{page-id}/scheduled_posts` chỉ hỗ trợ `GET` (không hỗ trợ `POST`/`DELETE` trực tiếp trên edge này).  
  * Do đó, để **sửa** hoặc **hủy** một bài đã hẹn lên Facebook (`fb_post_id` đã tồn tại):  
    * **Sửa bài hẹn (nội dung hoặc thời gian hẹn mới):** Hệ thống gọi `POST /{fb_post_id}` kèm `message` mới hoặc `scheduled_publish_time` mới, sau đó cập nhật DB `post_targets`.  
    * **Hủy/Xóa bài hẹn:** Hệ thống gọi `DELETE /{fb_post_id}`, kiểm tra `{ success: true }`, sau đó chuyển `post_targets.status = 'cancelled'` và xóa `fb_post_id` (lưu lịch sử vào `audit_logs`).

## **4.4. Luồng 4: Đăng Hàng loạt (Bulk Publishing), Giãn cách & Biến thể Nội dung**

* Một bài đăng hàng loạt lên nhiều Page hoặc Nhóm Page (tối đa 50 Pages duy nhất/lần) sẽ kiểm tra trước toàn bộ Page đích phải đang `status = 'active'`, `token_status IN ('valid', 'expiring_soon')`, `is_auto_post_enabled = TRUE`, và có đủ Page task yêu cầu (`CREATE_CONTENT` / `MANAGE` — cần đối chiếu tài liệu Meta). Nếu bất kỳ Page nào trong danh sách không hợp lệ hoặc không đủ quyền ở thời điểm nhận request, API trả lỗi nguyên tử (**All-or-Nothing ở bước tiếp nhận/xếp hàng**). Sau khi đã xếp hàng thành công thành **1 bản ghi `post_targets` \+ 1 job `pg-boss` độc lập cho mỗi Page** trong cùng DB transaction, quá trình thực thi ở Worker là **hoàn thành từng phần (Partial Completion)**: lỗi ở Page A chỉ retry job của Page A, bài gốc `posts.status` tổng hợp thành `completed` / `partial_failed` / `failed`.  
* Hỗ trợ biến thể nội dung riêng cho từng Page (`page_variants`) hoặc biến mẫu (`{page_name}`, `{hotline}`, `{hashtag}`) để tạo nội dung khác nhau và tránh trùng lặp.  
* Áp dụng giãn cách giữa các Page (`run_at = base_time + index * stagger_delay_sec + jitter`) để phân tải lời gọi API.

## **4.5. Luồng 5: Worker, Idempotency, Lease/Heartbeat, Phân loại Lỗi (`80001`, `368`, `190`) & Đối soát Bài kẹt**

```
[Worker nhận Job `post-publish-page` (singletonKey = target_id)]
  |
  |-- Bước 0: Kiểm tra cờ `needs_reconcile` (sau lỗi mơ hồ: timeout / đứt kết nối / 5xx)
  |     Nếu `needs_reconcile == true`: BẮT BUỘC gọi đối soát `/published_posts` (hoặc `/scheduled_posts`)
  |     trước khi retry. Nếu bài đã lên Facebook -> cập nhật `fb_post_id`, `status = 'published'`, dừng ngay!
  |
  |-- Bước 1: Kiểm tra Page Flag, Khung giờ (`allowed_time_windows`) & Quota (Khóa `FOR UPDATE` dòng Page)
  |     + Trong DB transaction: `SELECT ... FROM fb_pages WHERE id = :page_id FOR UPDATE`
  |     + Nếu `is_auto_post_enabled == false` hoặc `status != 'active'` -> Huỷ job (`cancelled`).
  |     + Kiểm tra giờ hiện tại (theo `Asia/Ho_Chi_Minh`) có nằm trong `allowed_time_windows` của Page không.
  |     + Đếm số bài trong ngày (`Asia/Ho_Chi_Minh`) gồm cả `status = 'published'` VÀ `status IN ('publishing', 'scheduled_on_fb')`
  |       với `is_dry_run = FALSE`, đồng thời kiểm tra `min_interval_seconds` và `buc_cooldown_until`.
  |     + Nếu ngoài khung giờ hoặc chạm quota/cooldown -> Dời `scheduled_for` sang khung giờ hợp lệ kế tiếp
  |       (KHÔNG tăng `attempt_count`), đẩy lại job với `startAfter` mới rồi kết thúc.
  |
  |-- Bước 2: Khóa trạng thái nguyên tử kèm Lease & Tính `effective_dry_run`
  |     effective_dry_run = (SERVER_DRY_RUN == true) || (target.is_dry_run == true)
  |     UPDATE post_targets
  |     SET status = 'publishing',
  |         is_dry_run = :effective_dry_run, -- Chuyển TRUE -> FALSE chỉ diễn ra tường minh tại câu UPDATE khóa này
  |         attempt_count = attempt_count + 1,
  |         publishing_started_at = NOW(),
  |         publishing_heartbeat_at = NOW(),
  |         publishing_lease_expires_at = NOW() + INTERVAL '5 minutes',
  |         updated_at = NOW()
  |     WHERE id = :target_id AND status IN ('scheduled', 'failed_retryable')
  |       AND fb_post_id IS NULL;
  |     -> Nếu rowCount == 0: Dừng ngay để giảm thiểu tối đa nguy cơ đăng trùng.
  |     -> Trong khi upload media/video dài, Worker định kỳ gia hạn `publishing_heartbeat_at` và `publishing_lease_expires_at`.
  |
  |-- Bước 3: Thực thi (Dry-Run hoặc Gọi Graph API với Header Authorization + appsecret_proof)
  |
  |-- Bước 4: Phân loại Lỗi Graph API (Error Classifier)
        |
        +---> [LỖI 190 (Mọi subcode) — Token hết hạn / mất quyền]
        |     - KHÔNG retry. Đánh dấu `failed` (`TOKEN_EXPIRED_190`).
        |     - Đặt `fb_pages.token_status = 'reauth_required'`, tạo cảnh báo cho Admin chạy Reauth.
        |
        +---> [LỖI 368 — Nội dung/Hành động bị Meta đánh dấu lạm dụng hoặc tạm chặn]
        |     - KHÔNG retry. Đánh dấu `failed` (`PAGE_BLOCKED_368`).
        |     - TỰ ĐỘNG TẠM DỪNG AUTO-POST TOÀN PAGE: Cập nhật `fb_pages.is_auto_post_enabled = false`,
        |       ghi `pause_reason = 'META_ERROR_368'`, huỷ/tạm hoãn các job sắp chạy của Page đó,
        |       và gửi cảnh báo khẩn cho Admin kiểm tra chất lượng Page.
        |
        +---> [LỖI 100, 200, 10 — Sai tham số hoặc thiếu Permission/Task]
        |     - KHÔNG retry. Đánh dấu `failed` (`INVALID_INPUT_OR_PERMISSION`).
        |
        +---> [LỖI RATE LIMIT / BUC: Mã `80001`, `4`, `17`, `32`, `613`, HTTP 429]
        |     ([Graph API Error 80001](https://developers.facebook.com/docs/graph-api/reference/user/accounts/))
        |     - Đọc header `X-Business-Use-Case-Usage` / `X-App-Usage` lấy thời gian hồi (`estimated_time_to_regain_access`).
        |     - Đặt trạng thái `failed_retryable` (`RATE_LIMIT_OR_BUC`) và retry theo cooldown/exponential backoff.
        |
        +---> [LỖI TẠM THỜI / MƠ HỒ: Mạng, Timeout, HTTP 5xx, Meta Code 1, 2]
              - Nếu lỗi xảy ra sau khi request HTTP đã gửi đi (timeout, socket hang up, 502/503/504):
                đặt `needs_reconcile = TRUE` để lần retry kế tiếp bắt buộc đối soát trước khi gọi lại POST.
              - Retry theo Exponential Backoff + Jitter (1m -> 5m -> 15m -> 45m).
```

### **Cơ chế Job Quét Bài Kẹt (`stuck-publishing-reconcile`) & Đối soát Worker Sập**

* **Vấn đề xử lý:** Nếu Worker bị sập đột ngột (crash, OOM, mất điện) ngay sau khi chuyển bản ghi sang `publishing` — đặc biệt là khi lệnh `POST` đã gửi tới Facebook thành công nhưng Worker chưa kịp lưu `fb_post_id` vào PostgreSQL — thì bài đăng sẽ bị kẹt ở `publishing`.  
* **Giải pháp:**  
  * Cron job **`stuck-publishing-reconcile` chạy định kỳ mỗi 5 phút** trên `pg-boss`.  
  * Quét tất cả bản ghi `post_targets` có `status = 'publishing'` và `publishing_lease_expires_at < NOW()` (hoặc `updated_at < NOW() - INTERVAL '5 minutes'`).  
  * Với mỗi bản ghi bị kẹt (nếu `is_dry_run = FALSE`), Worker đối soát gọi `GET /{page-id}/published_posts?fields=id,message,created_time,permalink_url&limit=10` (và `GET /{page-id}/scheduled_posts?fields=id,message,created_time,scheduled_publish_time&limit=10` nếu là luồng hẹn giờ qua Facebook).  
  * **So khớp gần đúng (Heuristic / Best-effort matching):** Đối chiếu `message` đã chuẩn hóa (hoặc đoạn đầu nội dung) kết hợp kiểm tra `created_time` nằm trong khoảng thời gian job bắt đầu chạy (`[publishing_started_at - 2m, now]`). *(Lưu ý: do API có thể thay đổi định dạng xuống dòng/link rút gọn, phép so khớp này mang tính gần đúng chứ không khẳng định tuyệt đối).*  
    * **Nếu tìm thấy bài khớp:** Cập nhật `fb_post_id`, `needs_reconcile = FALSE`, chuyển trạng thái sang `published` (hoặc `scheduled_on_fb`), ghi log đối soát thành công.  
    * **Nếu không tìm thấy:** Chuyển trạng thái về `failed_retryable` kèm `needs_reconcile = FALSE` (nếu còn lượt retry) để đẩy lại vào hàng đợi, hoặc chuyển sang `failed` kèm cảnh báo để Admin kiểm tra thủ công.

## **4.6. Luồng 6: Thu thập Thống kê (`post_insights_history`), Webhook (`X-Hub-Signature-256`) & RBAC**

* **Thu thập Thống kê:** Cron job lấy `reactions.summary(total_count)`, `comments.summary(total_count)`, `shares` trên Post node và các metric trong `configured_insight_metrics` trên `/{fb_post_id}/insights` (có fallback an toàn nếu metric bị deprecated — danh sách metric hợp lệ cần đối chiếu tài liệu Meta và kiểm tra trên App Dashboard), lưu snapshot theo thời gian vào `post_insights_history`.  
* **Bảo mật Webhook (`GET` & `POST /api/v1/webhooks/facebook`):**  
  * Áp dụng giới hạn tần suất (Rate Limit) theo IP cho endpoint Webhook.  
  * `GET /api/v1/webhooks/facebook`: Xác minh `hub.verify_token` bằng `timingSafeEqual` và trả về `hub.challenge` dạng **text thuần (`text/plain`)** theo yêu cầu bắt buộc của Meta (ngoại lệ duy nhất không bọc JSON `dry_run`).  
  * `POST /api/v1/webhooks/facebook`: Dùng middleware giữ nguyên `req.rawBody` (Buffer byte gốc, giới hạn kích thước tối đa 1 MB) trước khi parse JSON.  
  * Lấy chữ ký từ header `X-Hub-Signature-256`. Kiểm tra bắt buộc header khớp định dạng `^sha256=([0-9a-fA-F]{64})$`, tách phần hex 64 ký tự và **decode từ hex sang Buffer 32 bytes** trước khi so sánh với digest 32 bytes của HMAC-SHA256:

```js
const match = /^sha256=([0-9a-fA-F]{64})$/.exec(headerSig || '');
if (!match) {
  return res.status(401).json({ ok: false, dry_run: isDryRun, error: { code: 'INVALID_WEBHOOK_SIGNATURE' } });
}
const sigBuf = Buffer.from(match[1], 'hex'); // 32 bytes
const expectedBuf = crypto.createHmac('sha256', appSecret).update(req.rawBody).digest(); // 32 bytes
if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
  return res.status(401).json({ ok: false, dry_run: isDryRun, error: { code: 'INVALID_WEBHOOK_SIGNATURE' } });
}
```

  * Lưu `webhook_events` (dedup qua `delivery_hash`, có hạn lưu trữ `expires_at = NOW() + 30 days` được dọn dẹp bởi cron job `cleanup-expired`), đẩy vào queue `webhook-event-process` và trả về `200 OK` ngay.  
* **Phân quyền RBAC & Audit Log:**  
  * `admin`: toàn quyền mọi Page và cấu hình hệ thống (nhưng bị chặn tự khóa chính mình).  
  * `sub_user`: chỉ xem và thao tác trên các Page có trong `user_page_permissions` (mặc định mọi cờ quyền là `false` cho đến khi Admin cấp tường minh), và chỉ được sửa/xóa/đăng bài do chính mình tạo.  
  * `audit_logs`: ghi mọi thao tác theo `user_id` và `page_id`, chạy bộ lọc che toàn bộ token/secret/URL query nhạy cảm trước khi ghi.

