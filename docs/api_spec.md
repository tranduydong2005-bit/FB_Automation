# [Bước c] Đặc tả REST API, Cơ chế Xác thực, Phân quyền & Schema Validate

Tài liệu này định nghĩa chi tiết toàn bộ REST API của hệ thống (Base Path: `/api/v1`), bám sát kiến trúc tại [architecture.md](file:///Users/wter/Downloads/FB_Automation/docs/architecture.md) và schema cơ sở dữ liệu tại [001_initial_schema.sql](file:///Users/wter/Downloads/FB_Automation/migrations/001_initial_schema.sql), [002_sessions_and_idempotency.sql](file:///Users/wter/Downloads/FB_Automation/migrations/002_sessions_and_idempotency.sql).

---

## 1. Cơ chế Xác thực Người dùng, Quản lý Session & Khởi tạo Admin

### 1.1. Token Phiên Ngẫu nhiên 32-Byte + Bảng `sessions` (Không tự viết JWT)
1. **Sinh & Lưu trữ Session Token:**
   - Khi đăng nhập thành công, server sinh **opaque token ngẫu nhiên 32 bytes** (`crypto.randomBytes(32).toString('base64url')`, 256-bit entropy) và một **CSRF token ngẫu nhiên 32 bytes** (`crypto.randomBytes(32).toString('base64url')`).
   - **Tuyệt đối không tự viết hay dùng JWT.** Server chỉ lưu bản băm SHA-256 (`token_hash = sha256(raw_token)` và `csrf_token_hash = sha256(raw_csrf_token)`) vào bảng `sessions` ([002_sessions_and_idempotency.sql](file:///Users/wter/Downloads/FB_Automation/migrations/002_sessions_and_idempotency.sql)) kèm `user_id`, `created_at`, `expires_at`, `revoked_at`, `ip`, `user_agent`.
2. **Hai kênh truyền Token (Hỗ trợ cả Giao diện Web và Client API):**
   - **Kênh 1 — Giao diện Web (Cookie `HttpOnly` + Chống CSRF):**
     - Server đặt Cookie `fb_session=<raw_token>; HttpOnly; SameSite=Lax; Path=/; Max-Age=<ttl>` (bật thêm cờ `Secure` khi chạy HTTPS/production).
     - Đồng thời trả về `csrf_token` trong body của `POST /api/v1/auth/login` và `GET /api/v1/auth/me`.
     - **Cơ chế chống CSRF bắt buộc khi xác thực qua Cookie:** Với mọi request thay đổi trạng thái (`POST`, `PUT`, `PATCH`, `DELETE`), middleware bắt buộc:
       1. Kiểm tra header `X-CSRF-Token`: băm SHA-256 giá trị header và so sánh với `sessions.csrf_token_hash` bằng `crypto.timingSafeEqual` (kiểm tra độ dài buffer trước khi so sánh).
       2. Kiểm tra header `Origin` (hoặc `Referer`) phải thuộc danh sách `CORS_ALLOWED_ORIGINS`.
   - **Kênh 2 — Client API / CLI (`Authorization: Bearer`):**
     - Client gửi cùng `<raw_token>` đó qua header `Authorization: Bearer <raw_token>`.
     - Khi xác thực qua header `Authorization: Bearer` (và không dựa vào Cookie), trình duyệt không tự đính kèm cross-site nên không yêu cầu `X-CSRF-Token`.
3. **Kiểm tra Phiên & Thu hồi Tức thì (Immediate Revocation):**
   - Tại middleware `requireAuth`, server băm SHA-256 token nhận được và truy vấn `JOIN` giữa `sessions` và `users`:
     ```sql
     SELECT s.id AS session_id, s.csrf_token_hash, u.id AS user_id, u.email, u.role, u.is_active
     FROM sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = $1
       AND s.revoked_at IS NULL
       AND s.expires_at > NOW();
     ```
   - Nếu `u.is_active = FALSE` → từ chối ngay với `403 USER_DEACTIVATED`.
   - Khi đăng xuất (`POST /api/v1/auth/logout`) hoặc thu hồi phiên (`POST /api/v1/auth/sessions/revoke-all`, `DELETE /api/v1/auth/sessions/:sessionId`, `POST /api/v1/users/:userId/revoke-sessions`), hệ thống cập nhật `revoked_at = NOW()` để vô hiệu hóa phiên ngay lập tức.

### 1.2. Mật khẩu, Giới hạn Đăng nhập Sai & Khóa Tạm (Lockout)
1. **Băm mật khẩu:** Dùng `crypto.scrypt` + `crypto.timingSafeEqual` (module chuẩn `node:crypto`), lưu định dạng `scrypt$<N>$<r>$<p>$<salt_b64>$<hash_b64>`.
2. **Giới hạn đăng nhập sai & Khóa tạm tài khoản:**
   - Rate limit ở tầng IP cho `POST /api/v1/auth/login`: tối đa **5 requests / 15 phút** trên mỗi cặp `(IP, email)` và **15 requests / 15 phút** trên mỗi IP.
   - Trong bảng `users`: mỗi lần sai mật khẩu sẽ tăng `failed_login_attempts = failed_login_attempts + 1` và cập nhật `last_failed_login_at = NOW()`.
   - Khi `failed_login_attempts >= 5`: tự động khóa tạm tài khoản 15 phút (`locked_until = NOW() + INTERVAL '15 minutes'`), trả về `429 ACCOUNT_TEMPORARILY_LOCKED` kèm header `Retry-After`.
   - Khi đăng nhập đúng (và hết thời gian `locked_until`): reset `failed_login_attempts = 0, locked_until = NULL`.

### 1.3. Quy tắc Seed Admin (`scripts/seed-admin.mjs`)
- Không mở endpoint đăng ký công khai (`/register`).
- Script khởi tạo Admin đầu tiên (`scripts/seed-admin.mjs`) **bắt buộc nhận mật khẩu qua interactive prompt ẩn trên terminal** (đọc từ `stdin` ở chế độ tắt echo ký tự).
- **Tuyệt đối không nhận mật khẩu qua `process.argv`** (tránh lộ trong `ps aux` và lịch sử shell) và **không bao giờ in/log mật khẩu**.

---

## 2. Quy ước Chung về `dry_run`, `Idempotency-Key`, Bảo mật Upload, Rate Limit & CORS

### 2.1. Quy tắc Một chiều cho `dry_run` (One-Way Safety Override)
- **Nguyên tắc cốt lõi:** Request từ client **chỉ được phép ép `dry_run = true`**; việc **đăng thật (`dry_run = false`) chỉ xảy ra khi trên server đặt biến môi trường `DRY_RUN=false`** (và request không yêu cầu `dry_run: true`).
- Công thức tính trạng thái thực thi hiệu lực:
  ```js
  const effectiveDryRun = (config.DRY_RUN === true) || (req.body?.dry_run === true);
  ```
- Trong schema validate của mọi endpoint tạo/đặt lịch/đăng bài:
  - Trường `dry_run` trong request body chỉ chấp nhận `z.literal(true).optional()`.
  - Nếu client truyền `"dry_run": false`, validator từ chối ngay với `400 VALIDATION_ERROR` (*"Client chỉ được phép yêu cầu dry_run=true; chế độ đăng thật chỉ được bật khi DRY_RUN=false trên server"*).
- **Hiển thị rõ trong MỌI phản hồi:** Mọi JSON response (`2xx`, `4xx`, `5xx`) đều luôn có trường cấp gốc `"dry_run": true | false` phản ánh giá trị `effectiveDryRun`:
  ```json
  {
    "ok": true,
    "dry_run": true,
    "request_id": "req_01J9Z8K4M2N3P4Q5R6S7T8U9V0",
    "data": { ... },
    "pagination": {
      "limit": 20,
      "next_cursor": null,
      "has_more": false
    }
  }
  ```

### 2.2. Cơ chế `Idempotency-Key` & Bảng `idempotency_keys`
- **Bắt buộc gửi header `Idempotency-Key`** (`8..128` ký tự `^[A-Za-z0-9_.:-]+$`) cho các endpoint tạo/đặt lịch/đăng bài (`POST /api/v1/posts`, `POST /api/v1/posts/:postId/schedule`, `POST /api/v1/posts/:postId/publish-now`, `POST /api/v1/bulk-posts`, `POST /api/v1/recurring-schedules`).
- **Xử lý với bảng `idempotency_keys (key_hash, user_id, endpoint, request_hash, response_body, status_code, expires_at)`:**
  1. Server tính `key_hash = sha256(Idempotency-Key)` và `request_hash = sha256(canonical_json({ params, query, body }))`.
  2. Tra cứu/chèn nguyên tử theo khóa chính `(user_id, endpoint, key_hash)` (hạn mặc định `expires_at = NOW() + INTERVAL '24 hours'`):
     - **Trường hợp 1 (Khóa mới hoặc đã hết hạn):** Ghi dòng mới với `response_body = NULL, status_code = NULL`, thực thi nghiệp vụ, lưu `response_body` + `status_code` và trả kết quả.
     - **Trường hợp 2 (Cùng khóa, cùng `request_hash`, đã có `response_body`):** Không thực thi lại nghiệp vụ, trả về nguyên `status_code` và `response_body` đã lưu kèm header `Idempotent-Replayed: true`.
     - **Trường hợp 3 (Cùng khóa nhưng KHÁC `request_hash`, hoặc request trước đang xử lý `response_body IS NULL`):** Từ chối ngay lập tức với HTTP **`409 IDEMPOTENCY_CONFLICT`**.

### 2.3. Quy tắc Upload Media An toàn (`multer`)
1. **Giới hạn dung lượng:**
   - **Ảnh (`image`):** Tối đa **10 MB / file** (`10,485,760` bytes, cấu hình qua `MAX_IMAGE_SIZE_BYTES`); tối đa **10 ảnh** cho một bài `multi_photo`.
   - **Video (`video`):** Tối đa **200 MB / file** (`209,715,200` bytes, cấu hình qua `MAX_VIDEO_SIZE_BYTES`); tối đa **1 video** cho một bài `video`.
2. **Kiểm tra Magic Bytes (File Signature thực tế):**
   - Không tin tưởng `Content-Type` hay phần mở rộng tên file từ client. Sau khi nhận buffer/file tạm, server đọc các byte đầu tiên để xác minh chữ ký nhị phân:
     - `image/jpeg`: bắt đầu bằng `FF D8 FF`
     - `image/png`: bắt đầu bằng `89 50 4E 47 0D 0A 1A 0A`
     - `image/gif`: bắt đầu bằng `47 49 46 38 37 61` (`GIF87a`) hoặc `47 49 46 38 39 61` (`GIF89a`)
     - `image/webp`: byte `0..3` là `52 49 46 46` (`RIFF`) và byte `8..11` là `57 45 42 50` (`WEBP`)
     - `video/mp4` & `video/quicktime`: byte `4..7` là `66 74 79 70` (`ftyp`) với major brand hợp lệ (`isom`, `iso2`, `mp41`, `mp42`, `avc1`, `qt  `)
   - Nếu magic bytes không khớp → xóa ngay file tạm và trả `400 UNSUPPORTED_MEDIA_TYPE`.
3. **Tên file ngẫu nhiên & Lưu ngoài `public`:**
   - Đổi tên file trên đĩa thành `<uuid_v4>.<safe_ext>` (trong đó `<safe_ext>` lấy từ bảng ánh xạ magic bytes, tuyệt đối không nối chuỗi từ `originalname` của người dùng để chống Path Traversal).
   - Lưu tại thư mục nội bộ **nằm ngoài `public`** (mặc định `./storage/media/YYYY/MM/`, cấu hình qua `MEDIA_STORAGE_DIR`), không mount static route công khai.

### 2.4. Giới hạn Tần suất API (Rate Limiting), Giới hạn Bulk & Chính sách CORS Chặt
1. **Giới hạn tần suất gọi API (HTTP Rate Limiter):**
   - `POST /api/v1/auth/login`: tối đa **5 req / 15 phút / `(IP, email)`** và **15 req / 15 phút / `IP`**.
   - Các endpoint tạo/đặt lịch/đăng bài & OAuth sync: tối đa **30 req / phút / user**.
   - Các endpoint upload media (`POST /api/v1/media/*`): tối đa **20 req / phút / user**.
   - Các endpoint đọc/quản trị khác (`/api/v1/*`): tối đa **120 req / phút / user**.
   - Vượt giới hạn trả về `429 RATE_LIMITED` kèm header `Retry-After`.
2. **Giới hạn số Page tối đa mỗi Bulk Request:**
   - Mỗi lệnh `POST /api/v1/bulk-posts` (và `POST /api/v1/recurring-schedules`) chỉ cho phép tối đa **50 Pages đích duy nhất** (sau khi đã gộp và khử trùng lặp giữa `target_page_ids` và các Page thuộc `target_group_ids`, cấu hình qua `MAX_BULK_TARGET_PAGES=50`). Nếu tổng số Page đích `> 50` → trả về `400 BULK_PAGE_LIMIT_EXCEEDED`.
3. **CORS Chặt (Strict CORS):**
   - Chỉ cho phép các origin khớp chính xác với danh sách trong biến môi trường `CORS_ALLOWED_ORIGINS` (ví dụ `http://localhost:3000`); **cấm dùng `*` (wildcard)**.
   - Bật `credentials: true` cho origin hợp lệ; chỉ cho phép methods `GET, POST, PUT, PATCH, DELETE, OPTIONS` và headers `Content-Type, Authorization, Idempotency-Key, X-CSRF-Token`.
   - Mọi request có header `Origin` không nằm trong allowlist bị từ chối với `403 CORS_ORIGIN_DENIED`.

### 2.5. Định dạng Lỗi Thống nhất & Phân trang
- **Cấu trúc lỗi chuẩn:**
  ```json
  {
    "ok": false,
    "dry_run": true,
    "request_id": "req_01J9Z8K4M2N3P4Q5R6S7T8U9V0",
    "error": {
      "code": "IDEMPOTENCY_CONFLICT",
      "message": "Cùng Idempotency-Key nhưng nội dung request khác với lần gọi trước",
      "details": [],
      "reauth_required": false
    }
  }
  ```
- **Bảng mã lỗi chuẩn (`error.code`):**
  - `400`: `VALIDATION_ERROR`, `IDEMPOTENCY_KEY_REQUIRED`, `UNSUPPORTED_MEDIA_TYPE`, `BULK_PAGE_LIMIT_EXCEEDED`
  - `401`: `UNAUTHORIZED`, `SESSION_EXPIRED_OR_REVOKED`, `INVALID_WEBHOOK_SIGNATURE`
  - `403`: `USER_DEACTIVATED`, `FORBIDDEN_ROLE`, `PAGE_ACCESS_DENIED`, `CSRF_TOKEN_INVALID`, `CORS_ORIGIN_DENIED`
  - `404`: `RESOURCE_NOT_FOUND`
  - `409`: `IDEMPOTENCY_CONFLICT`, `DUPLICATE_CONTENT_HASH`, `PAGE_PAUSED_368`, `REAUTH_REQUIRED`, `INVALID_STATE_TRANSITION`
  - `413`: `MEDIA_FILE_TOO_LARGE`
  - `429`: `RATE_LIMITED`, `ACCOUNT_TEMPORARILY_LOCKED`, `PAGE_QUOTA_EXCEEDED`
  - `500`: `INTERNAL_ERROR`
- **Phân trang (`PaginationQuerySchema`):** Query `limit` (`1..100`, mặc định `20`) + `cursor` (base64url của `{ created_at, id }`), trả về `pagination: { limit, next_cursor, has_more }`.

---

## 3. Danh sách Endpoint Gom nhóm theo Thứ tự Triển khai (Kèm Mức ưu tiên `P0` / `P1` / `P2` & Phân quyền)

- **`P0`:** Các endpoint cốt lõi bắt buộc cho **Module 1 (Bước e)** và **Module 2 (Bước f)**.
- **`P1`:** Các endpoint chức năng chính của **Bước (g)** (Media, Lên lịch nâng cao, Đăng hàng loạt, Insights, Webhook, Phân quyền `sub_user`).
- **`P2`:** Các endpoint tiện ích quản trị mở rộng.

### Đợt 1 — Bước (e) / Module 1: Xác thực Session, OAuth Facebook Login for Business, Đồng bộ Page & Kiểm tra Token

| Mã | Ưu tiên | Method & Endpoint | Mô tả | `admin` | `sub_user` | Quyền theo Page / Ghi chú bảo mật |
| :--- | :---: | :--- | :--- | :---: | :---: | :--- |
| M1.1 | **P0** | `POST /api/v1/auth/login` | Đăng nhập, tạo dòng `sessions` (32-byte token), set Cookie `HttpOnly; SameSite=Lax` + trả `token` & `csrf_token` | ✅ | ✅ | Giới hạn 5 lần sai → khóa tạm 15 phút (`locked_until`). |
| M1.2 | **P0** | `POST /api/v1/auth/logout` | Đăng xuất: đặt `sessions.revoked_at = NOW()`, xóa Cookie | ✅ | ✅ | Yêu cầu `X-CSRF-Token` nếu dùng Cookie. |
| M1.3 | **P0** | `GET /api/v1/auth/me` | Lấy thông tin user hiện tại, `csrf_token` và danh sách quyền Page | ✅ | ✅ | Kiểm tra `users.is_active = TRUE`. |
| M1.4 | **P0** | `GET /api/v1/oauth/facebook/url` | Sinh URL OAuth Facebook Login for Business (`config_id = FB_LOGIN_CONFIG_ID`) + lưu `oauth_states` | ✅ | ❌ | Chỉ `admin`. |
| M1.5 | **P0** | `GET /api/v1/oauth/facebook/callback` | Xác thực `state` chống CSRF, đổi long-lived token qua `POST`, kiểm tra `/debug_token`, mã hóa AES-256-GCM + `key_id`, đồng bộ `/me/accounts` | ✅ | ❌ | Chỉ `admin`. Không đưa secret/token lên URL query. |
| M1.6 | **P0** | `GET /api/v1/connected-accounts` | Xem trạng thái tài khoản chính, `token_status`, hạn token & `reauth_instructions` | ✅ | ❌ | Chỉ `admin`. Tuyệt đối không trả chuỗi token. |
| M1.7 | **P0** | `POST /api/v1/connected-accounts/:accountId/sync` | Nút "Đồng bộ lại": quét `/me/accounts` (có phân trang), thêm Page mới, đánh dấu `revoked` Page bị gỡ quyền, kiểm tra `/debug_token` | ✅ | ❌ | Chỉ `admin`. Rate limit 30 req/phút. |
| M1.8 | **P0** | `GET /api/v1/pages` | Danh sách Page kèm trạng thái token, `is_auto_post_enabled`, `pause_reason` | ✅ (Tất cả) | ✅ (Được gán) | `sub_user` chỉ thấy Page có trong `user_page_permissions`. |
| M1.9 | **P0** | `GET /api/v1/pages/:pageId` | Xem chi tiết cấu hình 1 Page & số bài đã đăng thật trong ngày | ✅ | ✅ (Được gán) | Kiểm tra quyền truy cập Page. |
| M1.10 | **P0** | `PATCH /api/v1/pages/:pageId/config` | Bật/tắt `is_auto_post_enabled`, sửa `max_posts_per_day`, `min_interval_seconds`, `allowed_time_windows`, `template_variables`, `configured_insight_metrics` | ✅ | ❌ | Chỉ `admin`. |
| M1.11 | **P2** | `POST /api/v1/connected-accounts/:accountId/disconnect` | Ngắt kết nối tài khoản chính (đổi trạng thái `revoked`, tắt auto-post; không xóa cứng) | ✅ | ❌ | Chỉ `admin`. |

---

### Đợt 2 — Bước (f) / Module 2: Bài đăng Text/Link, Worker, Phân loại lỗi, Idempotency, Đối soát bài kẹt & Dry-Run

| Mã | Ưu tiên | Method & Endpoint | Mô tả | `admin` | `sub_user` | Quyền theo Page / Ghi chú bảo mật |
| :--- | :---: | :--- | :--- | :---: | :---: | :--- |
| M2.1 | **P0** | `POST /api/v1/posts` | Tạo bản nháp (`draft`) hoặc tạo kèm danh sách `targets` (kiểm tra trùng `content_hash`) | ✅ | ✅ | Bắt buộc `Idempotency-Key`. Kiểm tra `can_create_post = TRUE` trên mọi `page_id` đích. |
| M2.2 | **P0** | `GET /api/v1/posts` | Danh sách bài đăng gốc kèm tổng hợp trạng thái các Page đích | ✅ (Tất cả) | ✅ (Được gán) | Phân trang cursor. |
| M2.3 | **P0** | `GET /api/v1/posts/:postId` | Chi tiết bài đăng gốc & danh sách `post_targets` (kèm lỗi/dry_run_payload) | ✅ | ✅ | Kiểm tra quyền trên các `page_id` của bài. |
| M2.4 | **P0** | `PATCH /api/v1/posts/:postId` | Sửa bản nháp (`draft`) hoặc bài đang `scheduled` | ✅ | ✅ | Kiểm tra `can_create_post = TRUE`. |
| M2.5 | **P0** | `DELETE /api/v1/posts/:postId` | Xóa cứng nếu là `draft` / `cancelled` chưa đăng thật; từ chối xóa cứng nếu đã đăng thật / có insights | ✅ | ✅ | Tuân thủ quy tắc xóa Bước (b). |
| M2.6 | **P0** | `POST /api/v1/posts/:postId/publish-now` | Đẩy job đăng ngay vào `pg-boss` (cùng DB transaction) | ✅ | ✅ | Bắt buộc `Idempotency-Key`. Kiểm tra `can_publish_now = TRUE`. |
| M2.7 | **P0** | `POST /api/v1/post-targets/:targetId/retry` | Retry thủ công 1 Page đích bị `failed` / `failed_retryable` | ✅ | ✅ | Kiểm tra `can_publish_now = TRUE` trên `page_id`. |
| M2.8 | **P0** | `POST /api/v1/pages/:pageId/resume` | Mở khóa lại auto-post của Page sau khi xử lý lỗi `368` hoặc Reauth | ✅ | ❌ | Chỉ `admin`. |
| M2.9 | **P0** | `POST /api/v1/pages/:pageId/reconcile-posts` | Chạy đối soát thủ công bài kẹt `publishing` qua `/{page-id}/published_posts` | ✅ | ❌ | Chỉ `admin`. |

---

### Đợt 3 — Bước (g.1): Upload & Đăng Ảnh (1 ảnh, nhiều ảnh) và Video

| Mã | Ưu tiên | Method & Endpoint | Mô tả | `admin` | `sub_user` | Quyền theo Page / Ghi chú bảo mật |
| :--- | :---: | :--- | :--- | :---: | :---: | :--- |
| M3.1 | **P1** | `POST /api/v1/media/upload` | Upload ảnh (`<=10MB`) / video (`<=200MB`) local qua `multer`, kiểm tra magic bytes, đổi tên UUID, lưu ngoài `public` | ✅ | ✅ | `sub_user` cần `can_create_post = TRUE` trên ít nhất 1 Page. |
| M3.2 | **P1** | `POST /api/v1/media/from-url` | Đăng ký media từ URL HTTPS bên ngoài (hỗ trợ sau upload local) | ✅ | ✅ | `sub_user` cần `can_create_post = TRUE` trên ít nhất 1 Page. |
| M3.3 | **P1** | `GET /api/v1/media` | Danh sách media đã tải lên | ✅ | ✅ (Của mình) | Phân trang cursor. |

---

### Đợt 4 — Bước (g.2): Lên lịch theo giờ, Lịch lặp Hằng ngày/Tuần, `scheduled_publish_time` & Hủy/Sửa

| Mã | Ưu tiên | Method & Endpoint | Mô tả | `admin` | `sub_user` | Quyền theo Page / Ghi chú bảo mật |
| :--- | :---: | :--- | :--- | :---: | :---: | :--- |
| M4.1 | **P1** | `POST /api/v1/posts/:postId/schedule` | Đặt lịch đăng theo giờ (`internal` mặc định hoặc `fb_native` 10 phút – 30 ngày, múi giờ `Asia/Ho_Chi_Minh`) | ✅ | ✅ | Bắt buộc `Idempotency-Key`. Kiểm tra `can_schedule_post = TRUE`. |
| M4.2 | **P1** | `POST /api/v1/posts/:postId/cancel` | Hủy lịch đăng (hủy job `pg-boss` hoặc gọi `DELETE /{fb_post_id}` nếu `scheduled_on_fb`, chuyển sang `cancelled`) | ✅ | ✅ | Kiểm tra `can_schedule_post = TRUE`. |
| M4.3 | **P1** | `GET /api/v1/recurring-schedules` | Danh sách cấu hình lịch lặp hằng ngày/tuần | ✅ | ✅ | Lọc theo Page được gán. |
| M4.4 | **P1** | `POST /api/v1/recurring-schedules` | Tạo lịch lặp mới (`daily` / `weekly`, múi giờ `Asia/Ho_Chi_Minh`, tối đa 50 Pages) | ✅ | ✅ | Bắt buộc `Idempotency-Key`. Kiểm tra `can_create_post` + `can_schedule_post`. |
| M4.5 | **P1** | `PATCH /api/v1/recurring-schedules/:scheduleId` | Sửa cấu hình hoặc bật/tắt (`is_active`) lịch lặp | ✅ | ✅ | Kiểm tra `can_schedule_post = TRUE`. |
| M4.6 | **P1** | `DELETE /api/v1/recurring-schedules/:scheduleId` | Ngừng và xóa cấu hình lịch lặp (giữ nguyên các bài đã sinh trước đó) | ✅ | ✅ | Kiểm tra `can_schedule_post = TRUE`. |

---

### Đợt 5 — Bước (g.3): Đăng Hàng loạt (Bulk Publishing), Nhóm Page, Giãn cách + Jitter & Biến thể

| Mã | Ưu tiên | Method & Endpoint | Mô tả | `admin` | `sub_user` | Quyền theo Page / Ghi chú bảo mật |
| :--- | :---: | :--- | :--- | :---: | :---: | :--- |
| M5.1 | **P1** | `POST /api/v1/bulk-posts` | Đăng/hẹn giờ hàng loạt lên nhiều Page hoặc Nhóm Page (tối đa **50 Pages/request**, giãn cách + jitter + biến thể theo Page) | ✅ | ✅ | Bắt buộc `Idempotency-Key`. `sub_user` phải có đủ quyền trên **tất cả** Page đích. |
| M5.2 | **P1** | `GET /api/v1/page-groups` | Danh sách nhóm Page | ✅ | ✅ | `sub_user` chỉ thấy nhóm gồm các Page mình được gán. |
| M5.3 | **P1** | `POST /api/v1/page-groups` | Tạo nhóm Page mới (tối đa 50 Pages/nhóm) | ✅ | ❌ | Chỉ `admin`. |
| M5.4 | **P1** | `PUT /api/v1/page-groups/:groupId` | Cập nhật tên/mô tả và danh sách `page_ids` trong nhóm | ✅ | ❌ | Chỉ `admin`. |
| M5.5 | **P2** | `DELETE /api/v1/page-groups/:groupId` | Xóa nhóm Page (không ảnh hưởng dữ liệu Page) | ✅ | ❌ | Chỉ `admin`. |

---

### Đợt 6 — Bước (g.4): Thống kê Bài đăng & Page Insights Time-series

| Mã | Ưu tiên | Method & Endpoint | Mô tả | `admin` | `sub_user` | Quyền theo Page / Ghi chú bảo mật |
| :--- | :---: | :--- | :--- | :---: | :---: | :--- |
| M6.1 | **P1** | `GET /api/v1/post-targets/:targetId/insights` | Lịch sử time-series (`reactions`, `comments`, `shares` từ Post node; `reach` & `raw_insights_payload` từ `/insights`) | ✅ | ✅ | Kiểm tra `can_view_insights = TRUE` trên `page_id` của target. |
| M6.2 | **P1** | `POST /api/v1/post-targets/:targetId/insights/sync` | Đẩy job thu thập thống kê mới nhất cho 1 bài đăng | ✅ | ✅ | Kiểm tra `can_view_insights = TRUE`. |
| M6.3 | **P1** | `GET /api/v1/pages/:pageId/insights/summary` | Tổng hợp thống kê theo khoảng thời gian của 1 Page | ✅ | ✅ | Kiểm tra `can_view_insights = TRUE`. |

---

### Đợt 7 — Bước (g.5): Webhook Facebook (`X-Hub-Signature-256`)

| Mã | Ưu tiên | Method & Endpoint | Mô tả | `admin` | `sub_user` | Quyền theo Page / Ghi chú bảo mật |
| :--- | :---: | :--- | :--- | :---: | :---: | :--- |
| M7.1 | **P1** | `GET /api/v1/webhooks/facebook` | Xác minh Webhook (`hub.mode`, `hub.verify_token`, `hub.challenge`) | Public (Meta) | - | So sánh `hub.verify_token` bằng `crypto.timingSafeEqual`. |
| M7.2 | **P1** | `POST /api/v1/webhooks/facebook` | Xác thực `X-Hub-Signature-256` trên raw body, kiểm tra độ dài trước `timingSafeEqual`, lưu `webhook_events` & trả `200 OK` ngay | Public (Meta) | - | Xử lý bất đồng bộ qua worker `webhook-event-process`. |

---

### Đợt 8 — Bước (g.6): Phân quyền Người dùng Phụ (`sub_user`), Thu hồi Phiên, Cảnh báo & Audit Log

| Mã | Ưu tiên | Method & Endpoint | Mô tả | `admin` | `sub_user` | Quyền theo Page / Ghi chú bảo mật |
| :--- | :---: | :--- | :--- | :---: | :---: | :--- |
| M8.1 | **P1** | `GET /api/v1/users` | Danh sách người dùng (`admin` & `sub_user`) | ✅ | ❌ | Chỉ `admin`. |
| M8.2 | **P1** | `POST /api/v1/users` | Tạo tài khoản `sub_user` mới | ✅ | ❌ | Chỉ `admin`. |
| M8.3 | **P1** | `PATCH /api/v1/users/:userId` | Sửa tên, đổi mật khẩu, hoặc khóa/mở khóa bằng `is_active` (khi `is_active=false` tự động thu hồi mọi `sessions`) | ✅ | ❌ | Chỉ `admin`. |
| M8.4 | **P1** | `PUT /api/v1/users/:userId/page-permissions` | Gán/cập nhật quyền theo từng Page cho `sub_user` | ✅ | ❌ | Chỉ `admin`. |
| M8.5 | **P1** | `POST /api/v1/users/:userId/revoke-sessions` | Thu hồi toàn bộ phiên đăng nhập của 1 người dùng | ✅ | ❌ | Chỉ `admin`. |
| M8.6 | **P1** | `POST /api/v1/auth/sessions/revoke-all` | Tự thu hồi toàn bộ phiên đăng nhập của chính mình | ✅ | ✅ | Yêu cầu `X-CSRF-Token` nếu dùng Cookie. |
| M8.7 | **P2** | `GET /api/v1/auth/sessions` | Xem danh sách các phiên đang hoạt động của chính mình | ✅ | ✅ | Không trả về `token_hash`. |
| M8.8 | **P2** | `DELETE /api/v1/auth/sessions/:sessionId` | Thu hồi 1 phiên đăng nhập cụ thể của chính mình | ✅ | ✅ | Yêu cầu `X-CSRF-Token` nếu dùng Cookie. |
| M8.9 | **P1** | `GET /api/v1/alerts` | Danh sách cảnh báo vận hành (`REAUTH_REQUIRED`, `PAGE_PAUSED_368`, `RATE_LIMIT_BUC_80001`, v.v.) | ✅ (Tất cả) | ✅ (Page được gán) | Phân trang cursor. |
| M8.10 | **P1** | `PATCH /api/v1/alerts/:alertId/resolve` | Đánh dấu đã xử lý cảnh báo | ✅ | ❌ | Chỉ `admin`. |
| M8.11 | **P1** | `GET /api/v1/audit-logs` | Tra cứu nhật ký kiểm toán theo `user_id`, `page_id`, `action` | ✅ | ❌ | Chỉ `admin`. Metadata đã che nhạy cảm. |

---

## 4. Schema Validate Chi tiết cho Từng Nhóm Endpoint (`zod`)

Mọi schema request body đều dùng `.strict()` để từ chối các trường lạ không được khai báo.

### 4.1. Common Schemas (Dùng chung)
```ts
// 1. UUID Path Parameter
const UuidParamSchema = z.string().uuid();

// 2. Header Idempotency-Key bắt buộc cho các lệnh tạo/đặt lịch/đăng bài
const IdempotencyHeaderSchema = z.object({
  'idempotency-key': z
    .string()
    .trim()
    .min(8, 'Idempotency-Key tối thiểu 8 ký tự')
    .max(128, 'Idempotency-Key tối đa 128 ký tự')
    .regex(/^[A-Za-z0-9_.:-]+$/, 'Idempotency-Key chỉ chứa chữ, số và ký tự _ . : -'),
});

// 3. Header X-CSRF-Token (bắt buộc khi request ghi xác thực bằng Cookie)
const CsrfHeaderSchema = z.object({
  'x-csrf-token': z.string().trim().min(32).max(128),
});

// 4. Cờ dry_run một chiều trong request: chỉ cho phép ép dry_run = true
const RequestDryRunFieldSchema = z
  .literal(true, {
    errorMap: () => ({
      message: 'Request chỉ được phép truyền dry_run=true; đăng thật chỉ khi DRY_RUN=false trên server',
    }),
  })
  .optional();

// 5. Phân trang Cursor
const PaginationQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: z.string().trim().max(512).optional(),
});

// 6. Khung giờ cho phép theo Asia/Ho_Chi_Minh
const TimeWindowSchema = z
  .object({
    start: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Định dạng HH:mm (00:00 - 23:59)'),
    end: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Định dạng HH:mm (00:00 - 23:59)'),
  })
  .strict()
  .refine((w) => w.start < w.end, 'Giờ bắt đầu (start) phải nhỏ hơn giờ kết thúc (end)');
```

---

### 4.2. Schema Đợt 1 (Module 1): Auth, OAuth Facebook Login for Business & Pages

1. **`POST /api/v1/auth/login` (`P0`)**
   ```ts
   const LoginBodySchema = z.object({
     email: z.string().trim().toLowerCase().email().max(255),
     password: z.string().min(8).max(128),
   }).strict();
   ```
2. **`GET /api/v1/oauth/facebook/url` (`P0`)**
   ```ts
   const OAuthUrlQuerySchema = z.object({
     login_mode: z.enum(['business', 'standard']).default('business'),
   }).strict();
   ```
3. **`GET /api/v1/oauth/facebook/callback` (`P0`)**
   ```ts
   const OAuthCallbackQuerySchema = z.object({
     code: z.string().trim().min(1).max(2048),
     state: z.string().trim().min(32).max(256),
   });
   ```
4. **`PATCH /api/v1/pages/:pageId/config` (`P0`)**
   ```ts
   const UpdatePageConfigBodySchema = z.object({
     is_auto_post_enabled: z.boolean().optional(),
     max_posts_per_day: z.number().int().min(0).max(200).optional(),
     min_interval_seconds: z.number().int().min(0).max(86400).optional(),
     allowed_time_windows: z.array(TimeWindowSchema).min(1).max(6).optional(),
     template_variables: z
       .record(z.string().regex(/^[a-zA-Z0-9_]{1,32}$/), z.string().max(500))
       .optional(),
     configured_insight_metrics: z
       .array(z.string().trim().regex(/^[a-z0-9_]{2,64}$/))
       .max(25)
       .optional(),
   }).strict().refine((obj) => Object.keys(obj).length > 0, 'Cần truyền ít nhất 1 trường cấu hình để cập nhật');
   ```

---

### 4.3. Schema Đợt 2 (Module 2): Tạo/Sửa Bài đăng Text/Link & Đăng ngay

1. **`POST /api/v1/posts` (`P0` — Bắt buộc Header `Idempotency-Key`)**
   ```ts
   const CreatePostBodySchema = z.object({
     title: z.string().trim().max(255).optional(),
     post_type: z.enum(['text', 'link', 'photo', 'multi_photo', 'video']),
     base_message: z.string().trim().max(63206).default(''),
     link_url: z.string().url().max(2048).optional(),
     media_asset_ids: z.array(z.string().uuid()).max(10).default([]),
     dedup_window_hours: z.number().int().min(0).max(720).default(24),
     dry_run: RequestDryRunFieldSchema,
     targets: z
       .array(
         z.object({
           page_id: z.string().uuid(),
           variant_message: z.string().trim().max(63206).optional(),
         }).strict()
       )
       .max(50)
       .default([]),
   }).strict().superRefine((val, ctx) => {
     if (val.post_type === 'text' && val.base_message.length === 0) {
       ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['base_message'], message: 'Bài text bắt buộc có nội dung base_message' });
     }
     if (val.post_type === 'link' && !val.link_url) {
       ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['link_url'], message: 'Bài link bắt buộc có link_url' });
     }
     if ((val.post_type === 'text' || val.post_type === 'link') && val.media_asset_ids.length > 0) {
       ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['media_asset_ids'], message: 'Bài text/link không đính kèm media_asset_ids' });
     }
     if (val.post_type === 'photo' && val.media_asset_ids.length !== 1) {
       ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['media_asset_ids'], message: 'Bài photo đơn bắt buộc có đúng 1 media_asset_id' });
     }
     if (val.post_type === 'multi_photo' && (val.media_asset_ids.length < 2 || val.media_asset_ids.length > 10)) {
       ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['media_asset_ids'], message: 'Bài multi_photo cần từ 2 đến 10 ảnh' });
     }
     if (val.post_type === 'video' && val.media_asset_ids.length !== 1) {
       ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['media_asset_ids'], message: 'Bài video bắt buộc có đúng 1 media_asset_id' });
     }
   });
   ```

2. **`POST /api/v1/posts/:postId/publish-now` (`P0` — Bắt buộc Header `Idempotency-Key`)**
   ```ts
   const PublishNowBodySchema = z.object({
     dry_run: RequestDryRunFieldSchema,
     stagger_delay_sec: z.number().int().min(0).max(3600).default(0),
     jitter_max_sec: z.number().int().min(0).max(600).default(0),
   }).strict();
   ```

---

### 4.4. Schema Đợt 3, 4 & 5 (Bước g.1 – g.3): Media, Lên lịch & Đăng Hàng loạt

1. **`POST /api/v1/media/upload` (`P1` — `multipart/form-data`)**
   - Trường file: `file` (1 file mỗi request).
   - Giới hạn: Ảnh `<= 10 MB` (`image/jpeg`, `image/png`, `image/webp`, `image/gif`), Video `<= 200 MB` (`video/mp4`, `video/quicktime`).
   - Bắt buộc qua bộ kiểm tra Magic Bytes và lưu tên `<uuid_v4>.<ext>` ngoài thư mục `public`.
2. **`POST /api/v1/media/from-url` (`P1`)**
   ```ts
   const MediaFromUrlBodySchema = z.object({
     media_type: z.enum(['image', 'video']),
     remote_url: z.string().url().max(2048).refine((u) => u.startsWith('https://'), 'Chỉ chấp nhận URL HTTPS'),
     mime_type: z.enum(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'video/mp4', 'video/quicktime']),
   }).strict();
   ```
3. **`POST /api/v1/posts/:postId/schedule` (`P1` — Bắt buộc Header `Idempotency-Key`)**
   ```ts
   const SchedulePostBodySchema = z.object({
     schedule_mode: z.enum(['internal', 'fb_native']).default('internal'),
     scheduled_at: z.string().datetime({ offset: true }),
     timezone: z.literal('Asia/Ho_Chi_Minh').default('Asia/Ho_Chi_Minh'),
     stagger_delay_sec: z.number().int().min(0).max(3600).default(0),
     jitter_max_sec: z.number().int().min(0).max(600).default(0),
     dry_run: RequestDryRunFieldSchema,
   }).strict().superRefine((val, ctx) => {
     const targetMs = Date.parse(val.scheduled_at);
     const nowMs = Date.now();
     if (val.schedule_mode === 'fb_native') {
       const minMs = nowMs + 10 * 60 * 1000;
       const maxMs = nowMs + 30 * 24 * 60 * 60 * 1000;
       if (targetMs < minMs || targetMs > maxMs) {
         ctx.addIssue({
           code: z.ZodIssueCode.custom,
           path: ['scheduled_at'],
           message: 'Khi dùng schedule_mode=fb_native, scheduled_at phải cách hiện tại từ 10 phút đến 30 ngày',
         });
       }
     } else if (targetMs <= nowMs + 30 * 1000) {
       ctx.addIssue({
         code: z.ZodIssueCode.custom,
         path: ['scheduled_at'],
         message: 'Thời gian hẹn giờ phải lớn hơn thời điểm hiện tại ít nhất 30 giây',
       });
     }
   });
   ```
4. **`POST /api/v1/bulk-posts` (`P1` — Bắt buộc Header `Idempotency-Key`, Tối đa 50 Pages)**
   ```ts
   const BulkPostBodySchema = z.object({
     title: z.string().trim().max(255).optional(),
     post_type: z.enum(['text', 'link', 'photo', 'multi_photo', 'video']),
     base_message: z.string().trim().max(63206).default(''),
     link_url: z.string().url().max(2048).optional(),
     media_asset_ids: z.array(z.string().uuid()).max(10).default([]),
     target_page_ids: z.array(z.string().uuid()).max(50).default([]),
     target_group_ids: z.array(z.string().uuid()).max(20).default([]),
     page_variants: z.record(z.string().uuid(), z.string().trim().min(1).max(63206)).default({}),
     schedule_mode: z.enum(['immediate', 'internal', 'fb_native']).default('internal'),
     scheduled_at: z.string().datetime({ offset: true }).optional(),
     timezone: z.literal('Asia/Ho_Chi_Minh').default('Asia/Ho_Chi_Minh'),
     stagger_delay_sec: z.number().int().min(0).max(3600).default(60),
     jitter_max_sec: z.number().int().min(0).max(600).default(30),
     dedup_window_hours: z.number().int().min(0).max(720).default(24),
     dry_run: RequestDryRunFieldSchema,
   }).strict().refine(
     (v) => v.target_page_ids.length > 0 || v.target_group_ids.length > 0,
     'Phải chọn ít nhất 1 Page đích (target_page_ids) hoặc 1 Nhóm Page (target_group_ids)'
   );
   // Lưu ý tầng Service: sau khi mở rộng target_group_ids thành danh sách page_id duy nhất,
   // nếu tổng số Page > 50 (MAX_BULK_TARGET_PAGES) thì từ chối ngay với 400 BULK_PAGE_LIMIT_EXCEEDED.
   ```
5. **`POST /api/v1/recurring-schedules` (`P1` — Bắt buộc Header `Idempotency-Key`)**
   ```ts
   const CreateRecurringScheduleBodySchema = z.object({
     title: z.string().trim().min(2).max(255),
     post_type: z.enum(['text', 'link', 'photo', 'multi_photo', 'video']),
     base_message: z.string().trim().max(63206).default(''),
     link_url: z.string().url().max(2048).optional(),
     media_asset_ids: z.array(z.string().uuid()).max(10).default([]),
     frequency: z.enum(['daily', 'weekly']),
     days_of_week: z.array(z.number().int().min(1).max(7)).max(7).default([]),
     time_of_day: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/),
     timezone:ZLiteralAsiaHoChiMinh,
     start_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
     end_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
     stagger_delay_sec: z.number().int().min(0).max(3600).default(60),
     jitter_max_sec: z.number().int().min(0).max(600).default(30),
     target_page_ids: z.array(z.string().uuid()).max(50).default([]),
     target_group_ids: z.array(z.string().uuid()).max(20).default([]),
     page_variants: z.record(z.string().uuid(), z.string().trim().min(1).max(63206)).default({}),
     dry_run: RequestDryRunFieldSchema,
   }).strict().refine(
     (v) => v.frequency !== 'weekly' || v.days_of_week.length > 0,
     'Lịch lặp hằng tuần (weekly) bắt buộc chọn ít nhất 1 ngày trong days_of_week (1..7)'
   );
   ```

---

### 4.5. Schema Đợt 6, 7 & 8 (Bước g.4 – g.6): Insights, Webhook, Users & Audit Logs

1. **`GET /api/v1/post-targets/:targetId/insights` & `GET /api/v1/pages/:pageId/insights/summary` (`P1`)**
   ```ts
   const InsightsQuerySchema = PaginationQuerySchema.extend({
     from: z.string().datetime({ offset: true }).optional(),
     to: z.string().datetime({ offset: true }).optional(),
     include_dry_run: z.coerce.boolean().default(false),
   }).strict();
   ```
2. **`GET /api/v1/webhooks/facebook` & `POST /api/v1/webhooks/facebook` (`P1`)**
   ```ts
   const WebhookVerifyQuerySchema = z.object({
     'hub.mode': z.literal('subscribe'),
     'hub.verify_token': z.string().min(1).max(256),
     'hub.challenge': z.string().min(1).max(256),
   });

   const WebhookSignatureHeaderSchema = z.object({
     'x-hub-signature-256': z.string().regex(/^sha256=[a-fA-F0-9]{64}$/),
   });
   ```
3. **`POST /api/v1/users`, `PATCH /api/v1/users/:userId`, `PUT /api/v1/users/:userId/page-permissions` (`P1` — Chỉ Admin)**
   ```ts
   const CreateUserBodySchema = z.object({
     email: z.string().trim().toLowerCase().email().max(255),
     password: z.string().min(10).max(128),
     full_name: z.string().trim().min(2).max(255),
     role: z.enum(['admin', 'sub_user']).default('sub_user'),
   }).strict();

   const UpdateUserBodySchema = z.object({
     full_name: z.string().trim().min(2).max(255).optional(),
     password: z.string().min(10).max(128).optional(),
     is_active: z.boolean().optional(),
   }).strict().refine((obj) => Object.keys(obj).length > 0, 'Cần ít nhất 1 trường để cập nhật');

   const SetUserPagePermissionsBodySchema = z.object({
     permissions: z.array(
       z.object({
         page_id: z.string().uuid(),
         can_create_post: z.boolean().default(true),
         can_schedule_post: z.boolean().default(true),
         can_publish_now: z.boolean().default(true),
         can_view_insights: z.boolean().default(true),
       }).strict()
     ).max(50),
   }).strict();
   ```
