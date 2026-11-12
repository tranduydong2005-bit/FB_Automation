# [Bước c] Đặc tả REST API, Cơ chế Xác thực, Phân quyền & Schema Validate

Tài liệu này định nghĩa chi tiết toàn bộ REST API của hệ thống (Base Path: `/api/v1`), bám sát kiến trúc tại [architecture.md](file:///Users/wter/Downloads/FB_Automation/docs/architecture.md) và schema cơ sở dữ liệu tại [001_initial_schema.sql](file:///Users/wter/Downloads/FB_Automation/migrations/001_initial_schema.sql).

---

## 1. Đề xuất Cơ chế Xác thực Người dùng (Admin & Sub-users) kèm Lý do

### 1.1. Mô hình đề xuất: **Short-lived Signed Bearer Token (HMAC-SHA256 JWT) + Kiểm tra `is_active` & `user_page_permissions` trực tiếp trên PostgreSQL**

1. **Lưu trữ mật khẩu:**
   - Băm mật khẩu bằng thuật toán **`scrypt`** tích hợp sẵn trong module chuẩn `node:crypto` của Node.js `v26.13.0` (kèm salt ngẫu nhiên 16 bytes, lưu định dạng `scrypt$<N>$<r>$<p>$<salt_b64>$<hash_b64>`), so sánh bằng `crypto.timingSafeEqual`.
   - **Lý do:** Chuẩn bảo mật cao (kháng phần cứng GPU/ASIC), **không cần cài đặt native C++ addon** như `bcrypt`/`argon2` (tránh lỗi biên dịch `node-gyp` trên Node v26), giảm bề mặt phụ thuộc bên thứ ba.
2. **Cấp phát & Xác thực Token phiên làm việc:**
   - Khi đăng nhập (`POST /api/v1/auth/login`), hệ thống kiểm tra `users.is_active = TRUE`, cập nhật `last_login_at`, và trả về **Access Token** ngắn hạn (mặc định `8h` hoặc cấu hình qua `AUTH_TOKEN_TTL_SECONDS`, ký bằng `HMAC-SHA256` với `AUTH_JWT_SECRET`).
   - Client gửi token qua HTTP Header: `Authorization: Bearer <token>`.
3. **Kiểm tra trạng thái thực tế trong DB tại Middleware (`requireAuth` & `requirePagePermission`):**
   - Ở mỗi request có xác thực, sau khi verify chữ ký và hạn `exp` của token, middleware thực hiện truy vấn nhẹ theo khóa chính `users.id` (`SELECT id, email, role, is_active FROM users WHERE id = $1`).
   - Nếu `is_active = FALSE` → từ chối ngay lập tức với `403 USER_DEACTIVATED`.
   - Khi thao tác trên một hoặc nhiều Page (`page_id`), nếu `role = 'sub_user'`, middleware truy vấn bảng `user_page_permissions` để kiểm tra user có được gán Page đó và có đủ cờ quyền (`can_create_post`, `can_schedule_post`, `can_publish_now`, `can_view_insights`) hay không.
4. **Lý do chọn hướng kết hợp này thay vì Stateless JWT thuần túy hoặc Redis Session:**
   - **Thu hồi quyền tức thì (Immediate Revocation):** Với JWT thuần túy (stateless), khi Admin khóa `sub_user` (`is_active = FALSE`) hoặc gỡ quyền Page, user đó vẫn tiếp tục gọi API đăng bài được cho tới khi JWT hết hạn. Vì hệ thống chỉ phục vụ **1 Admin và vài người dùng phụ**, việc tra cứu PK trên PostgreSQL local tốn `< 1ms` nhưng đảm bảo thu hồi quyền **tức thời 100%**.
   - **Không cần Redis:** Phù hợp hoàn toàn với ràng buộc kiến trúc không dùng Redis.
   - **Khởi tạo Admin an toàn:** Không mở API đăng ký công khai (`/register`). Tài khoản Admin đầu tiên được khởi tạo qua CLI script nội bộ (`scripts/seed-admin.mjs`); chỉ Admin mới có quyền tạo/khóa tài khoản `sub_user`.

---

## 2. Quy ước Chung của REST API

### 2.1. Cờ `dry_run` hiển thị rõ trong MỌI phản hồi (Response Envelope)
Mọi phản hồi JSON từ server (cả `2xx` thành công lẫn `4xx`/`5xx` lỗi) **bắt buộc có trường `dry_run` (boolean)** ở cấp gốc để Admin và người dùng phụ luôn biết rõ hệ thống/thao tác đang ở chế độ chạy thử (`DRY_RUN=true` mặc định) hay gọi Graph API thật (`DRY_RUN=false`):

```json
{
  "ok": true,
  "dry_run": true,
  "request_id": "req_01J9Z8K4M2N3P4Q5R6S7T8U9V0",
  "data": { ... },
  "pagination": {
    "limit": 20,
    "next_cursor": "eyJjcmVhdGVkX2F0IjoiMjAyNi0xMS0xMlQxNjoyMDowMFoiLCJpZCI6IjAwMDAwMDAwLTAwMDAtMDAwMC0wMDAwLTAwMDAwMDAwMDAwMSJ9",
    "has_more": false
  }
}
```

### 2.2. Định dạng Lỗi Thống nhất (Standard Error Response)
Mọi lỗi đều trả về cùng một cấu trúc JSON chuẩn (đã qua bộ lọc che token/secret/URL nhạy cảm):

```json
{
  "ok": false,
  "dry_run": true,
  "request_id": "req_01J9Z8K4M2N3P4Q5R6S7T8U9V0",
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Dữ liệu đầu vào không hợp lệ",
    "details": [
      {
        "path": "body.scheduled_at",
        "issue": "Khi dùng schedule_mode='fb_native', thời gian hẹn phải cách hiện tại từ 10 phút đến 30 ngày"
      }
    ],
    "reauth_required": false
  }
}
```

| HTTP Status | Mã lỗi (`error.code`) | Ý nghĩa |
| :--- | :--- | :--- |
| `400` | `VALIDATION_ERROR` | Payload, query hoặc param không đúng schema validate. |
| `400` | `IDEMPOTENCY_KEY_REQUIRED` | Thiếu header `Idempotency-Key` ở các endpoint tạo/đặt lịch/đăng bài. |
| `401` | `UNAUTHORIZED` | Thiếu hoặc sai `Authorization: Bearer <token>`, hoặc token hết hạn. |
| `401` | `INVALID_WEBHOOK_SIGNATURE` | Chữ ký `X-Hub-Signature-256` trên raw body không hợp lệ hoặc sai độ dài. |
| `403` | `USER_DEACTIVATED` | Tài khoản người dùng đã bị khóa (`users.is_active = FALSE`). |
| `403` | `FORBIDDEN_ROLE` | Chỉ `admin` mới được gọi endpoint này. |
| `403` | `PAGE_ACCESS_DENIED` | `sub_user` không được gán quyền trên Page đích hoặc thiếu cờ quyền tương ứng. |
| `404` | `RESOURCE_NOT_FOUND` | Không tìm thấy bản ghi (hoặc `sub_user` truy cập Page không thuộc phạm vi). |
| `409` | `IDEMPOTENCY_CONFLICT` | Trùng `Idempotency-Key` nhưng nội dung request khác với lần gọi trước. |
| `409` | `DUPLICATE_CONTENT_HASH` | Bài đăng trùng `content_hash` với một bài thật (`is_dry_run = FALSE`) trên cùng Page trong cửa sổ `dedup_window_hours`. |
| `409` | `PAGE_PAUSED_368` | Page đang bị tạm dừng auto-post do mã lỗi Meta `368` (hoặc `is_auto_post_enabled = FALSE`). |
| `409` | `REAUTH_REQUIRED` | Token tài khoản chính/Page ở trạng thái `reauth_required` (lỗi `190`), cần Admin kết nối lại OAuth. |
| `409` | `INVALID_STATE_TRANSITION` | Không thể sửa/xóa cứng bài đã đăng thật hoặc đang ở trạng thái `publishing`. |
| `429` | `PAGE_QUOTA_EXCEEDED` | Vượt quá `max_posts_per_day`, vi phạm `min_interval_seconds`, hoặc Page đang trong thời gian cooldown BUC `80001`. |
| `500` | `INTERNAL_ERROR` | Lỗi nội bộ hệ thống (đã che thông tin nhạy cảm). |

### 2.3. Chuẩn Phân trang (Pagination Schema)
Áp dụng cho tất cả các endpoint danh sách (`GET`):
- **Query Schema (`PaginationQuerySchema`):**
  - `limit`: integer, tùy chọn, mặc định `20`, tối thiểu `1`, tối đa `100`.
  - `cursor`: string (base64url mã hóa `{ created_at, id }`), tùy chọn.
- **Response `pagination`:** `{ limit: number, next_cursor: string | null, has_more: boolean }`.

### 2.4. Cơ chế Header `Idempotency-Key` khi Tạo / Đặt lịch / Đăng bài
- **Áp dụng bắt buộc cho:**
  1. `POST /api/v1/posts` (khi tạo kèm danh sách `targets` hoặc đặt lịch ngay)
  2. `POST /api/v1/posts/:postId/schedule`
  3. `POST /api/v1/posts/:postId/publish-now`
  4. `POST /api/v1/bulk-posts`
  5. `POST /api/v1/recurring-schedules`
- **Quy tắc Validate Header:**
  - Header tên `Idempotency-Key`: string, bắt buộc, độ dài `8..128` ký tự, khớp biểu thức `^[A-Za-z0-9_.:-]+$`.
- **Cách ánh xạ xuống Database (`post_targets.idempotency_key`):**
  - Với mỗi Page đích (`page_id`) trong lần gọi có header `<client_idem_key>`, hệ thống sinh khóa định danh duy nhất cấp target:
    `idempotency_key = sha256(user_id + ":" + client_idem_key + ":" + page_id)`
  - Nhờ ràng buộc `UNIQUE (idempotency_key)` trên bảng `post_targets` (trong cùng DB transaction với `pg-boss`), nếu client retry do rớt mạng, hệ thống nhận diện ngay qua `idempotency_key` đã tồn tại và trả về kết quả cũ kèm header `Idempotent-Replayed: true`, tuyệt đối không đẩy trùng job vào hàng đợi.

---

## 3. Bảng Ma trận Phân quyền theo Vai trò (`admin` / `sub_user`) và theo Page

| STT | Method & Endpoint | Mô tả ngắn | `admin` | `sub_user` | Điều kiện kiểm tra theo Page (`user_page_permissions`) |
| :--- | :--- | :--- | :---: | :---: | :--- |
| **A** | **Xác thực (`/api/v1/auth`)** | | | | |
| A1 | `POST /api/v1/auth/login` | Đăng nhập nhận Bearer Token | ✅ | ✅ | Kiểm tra `users.is_active = TRUE`. |
| A2 | `POST /api/v1/auth/logout` | Đăng xuất (ghi audit log) | ✅ | ✅ | - |
| A3 | `GET /api/v1/auth/me` | Lấy thông tin user hiện tại & danh sách quyền Page | ✅ | ✅ | Trả kèm danh sách `page_permissions` của user. |
| **B** | **Quản lý Người dùng phụ & Quyền (`/api/v1/users`)** | | | | |
| B1 | `GET /api/v1/users` | Danh sách người dùng | ✅ | ❌ | Chỉ `admin`. |
| B2 | `POST /api/v1/users` | Tạo tài khoản `sub_user` | ✅ | ❌ | Chỉ `admin`. |
| B3 | `PATCH /api/v1/users/:userId` | Sửa tên, đổi mật khẩu, hoặc khóa/mở khóa (`is_active`) | ✅ | ❌ | Chỉ `admin` (không xóa cứng user). |
| B4 | `PUT /api/v1/users/:userId/page-permissions` | Gán/cập nhật quyền trên từng Page cho `sub_user` | ✅ | ❌ | Chỉ `admin`. |
| **C** | **OAuth Facebook Login for Business & Tài khoản chính** | | | | |
| C1 | `GET /api/v1/oauth/facebook/url` | Tạo URL OAuth (dùng `FB_LOGIN_CONFIG_ID` + lưu `oauth_states`) | ✅ | ❌ | Chỉ `admin`. |
| C2 | `GET /api/v1/oauth/facebook/callback` | Callback nhận `code` + `state`, đổi long-lived token, mã hóa AES-256-GCM, đồng bộ `/me/accounts` | ✅ | ❌ | Xác thực `state_hash` (chống CSRF, dùng 1 lần) gắn với `admin`. |
| C3 | `GET /api/v1/connected-accounts` | Xem trạng thái tài khoản chính, hạn token & hướng dẫn `reauth_instructions` | ✅ | ❌ | Chỉ `admin` (không bao giờ trả về chuỗi token gốc/mã hóa). |
| C4 | `POST /api/v1/connected-accounts/:accountId/sync` | Nút "Đồng bộ lại" danh sách Page (`/me/accounts` có phân trang) & kiểm tra `/debug_token` | ✅ | ❌ | Chỉ `admin`. |
| C5 | `POST /api/v1/connected-accounts/:accountId/disconnect` | Ngắt kết nối tài khoản chính (đổi trạng thái `revoked`, tắt auto-post; không xóa cứng) | ✅ | ❌ | Chỉ `admin`. |
| **D** | **Facebook Pages & Nhóm Page (`/api/v1/pages`, `/api/v1/page-groups`)** | | | | |
| D1 | `GET /api/v1/pages` | Danh sách Page & trạng thái token/auto-post | ✅ (Tất cả) | ✅ (Chỉ Page được gán) | `sub_user`: `WHERE id IN (SELECT page_id FROM user_page_permissions WHERE user_id = :uid)`. |
| D2 | `GET /api/v1/pages/:pageId` | Xem chi tiết cấu hình 1 Page & quota đã dùng trong ngày | ✅ | ✅ (Nếu được gán) | Kiểm tra tồn tại bản ghi trong `user_page_permissions`. |
| D3 | `PATCH /api/v1/pages/:pageId/config` | Bật/tắt `is_auto_post_enabled`, cấu hình `max_posts_per_day`, `min_interval_seconds`, `allowed_time_windows`, `template_variables`, `configured_insight_metrics` | ✅ | ❌ | Chỉ `admin`. |
| D4 | `POST /api/v1/pages/:pageId/resume` | Mở khóa lại Page sau khi đã kiểm tra lỗi `368` hoặc Reauth | ✅ | ❌ | Chỉ `admin`. |
| D5 | `GET /api/v1/page-groups` | Danh sách nhóm Page | ✅ (Tất cả) | ✅ (Lọc theo Page có quyền) | `sub_user` chỉ thấy nhóm mà mình có quyền trên toàn bộ Page thành viên. |
| D6 | `POST /api/v1/page-groups` | Tạo nhóm Page mới | ✅ | ❌ | Chỉ `admin`. |
| D7 | `PUT /api/v1/page-groups/:groupId` | Cập nhật tên/mô tả và danh sách `page_ids` trong nhóm | ✅ | ❌ | Chỉ `admin`. |
| D8 | `DELETE /api/v1/page-groups/:groupId` | Xóa nhóm Page (chỉ xóa bảng gom nhóm, không ảnh hưởng Page) | ✅ | ❌ | Chỉ `admin`. |
| **E** | **Media Upload (`/api/v1/media`)** | | | | |
| E1 | `POST /api/v1/media/upload` | Upload file ảnh/video local qua `multer` (kiểm tra MIME, kích thước, băm SHA-256) | ✅ | ✅ | `sub_user` phải có `can_create_post = TRUE` trên ít nhất 1 Page. |
| E2 | `POST /api/v1/media/from-url` | Đăng ký media từ URL bên ngoài (hỗ trợ sau) | ✅ | ✅ | `sub_user` phải có `can_create_post = TRUE` trên ít nhất 1 Page. |
| E3 | `GET /api/v1/media` | Danh sách media đã tải lên | ✅ | ✅ (Của mình) | `sub_user` chỉ xem media do mình tải lên. |
| **F** | **Bài đăng, Lên lịch & Đối soát (`/api/v1/posts`)** | | | | |
| F1 | `GET /api/v1/posts` | Danh sách bài đăng gốc kèm tổng hợp trạng thái các Page đích | ✅ (Tất cả) | ✅ (Bài trên Page được gán) | Lọc theo Page được phép truy cập. |
| F2 | `GET /api/v1/posts/:postId` | Chi tiết bài đăng gốc & trạng thái từng `post_targets` | ✅ | ✅ | Kiểm tra quyền trên các `page_id` thuộc bài đăng. |
| F3 | `POST /api/v1/posts` | Tạo bản nháp (`draft`) hoặc tạo kèm danh sách `targets` (bắt buộc `Idempotency-Key`) | ✅ | ✅ | Kiểm tra `can_create_post = TRUE` trên mọi `page_id` đích. |
| F4 | `PATCH /api/v1/posts/:postId` | Sửa bản nháp (`draft`) hoặc sửa nội dung/giờ hẹn của bài đang `scheduled` / `scheduled_on_fb` | ✅ | ✅ | Kiểm tra `can_create_post = TRUE` (và `can_schedule_post` nếu đang hẹn giờ). Nếu `scheduled_on_fb` thì gọi `POST /{fb_post_id}` cập nhật. |
| F5 | `DELETE /api/v1/posts/:postId` | Xóa cứng nếu là `draft` / `cancelled` chưa đăng thật; từ chối xóa cứng nếu đã đăng thật / có insights | ✅ | ✅ (Bài của mình) | Tuân thủ nghiêm ngặt quy tắc xóa ở Bước (b). |
| F6 | `POST /api/v1/posts/:postId/schedule` | Đặt lịch đăng (nội bộ `pg-boss` hoặc `fb_native` `scheduled_publish_time`) — bắt buộc `Idempotency-Key` | ✅ | ✅ | Kiểm tra `can_schedule_post = TRUE` trên mọi `page_id` đích. |
| F7 | `POST /api/v1/posts/:postId/publish-now` | Đẩy đăng ngay vào hàng đợi — bắt buộc `Idempotency-Key` | ✅ | ✅ | Kiểm tra `can_publish_now = TRUE` trên mọi `page_id` đích. |
| F8 | `POST /api/v1/posts/:postId/cancel` | Hủy lịch đăng (hủy job `pg-boss` hoặc gọi `DELETE /{fb_post_id}` nếu `scheduled_on_fb`, chuyển sang `cancelled`) | ✅ | ✅ | Kiểm tra `can_schedule_post = TRUE` trên mọi `page_id` đích. |
| F9 | `POST /api/v1/post-targets/:targetId/retry` | Retry thủ công 1 Page đích bị `failed` / `failed_retryable` | ✅ | ✅ | Kiểm tra `can_publish_now = TRUE` trên `page_id` của target. |
| F10 | `POST /api/v1/pages/:pageId/reconcile-posts` | Chạy đối soát thủ công bài kẹt `publishing` / bài hẹn `scheduled_on_fb` qua `/published_posts` & `/scheduled_posts` | ✅ | ❌ | Chỉ `admin`. |
| **G** | **Đăng Hàng loạt & Lịch Lặp lại (`/api/v1/bulk-posts`, `/api/v1/recurring-schedules`)** | | | | |
| G1 | `POST /api/v1/bulk-posts` | Đăng/hẹn giờ hàng loạt lên nhiều Page hoặc Nhóm Page (có giãn cách + jitter + biến thể nội dung) — bắt buộc `Idempotency-Key` | ✅ | ✅ | `sub_user` phải có `can_create_post` + (`can_schedule_post` hoặc `can_publish_now`) trên **mọi** Page đích. |
| G2 | `GET /api/v1/recurring-schedules` | Danh sách lịch lặp hằng ngày/tuần | ✅ | ✅ | Lọc theo Page được gán. |
| G3 | `POST /api/v1/recurring-schedules` | Tạo lịch lặp mới (múi giờ `Asia/Ho_Chi_Minh`) — bắt buộc `Idempotency-Key` | ✅ | ✅ | Kiểm tra `can_create_post` + `can_schedule_post` trên mọi Page đích. |
| G4 | `PATCH /api/v1/recurring-schedules/:scheduleId` | Sửa cấu hình hoặc tạm dừng/bật lại (`is_active`) lịch lặp | ✅ | ✅ | Kiểm tra `can_schedule_post` trên mọi Page đích. |
| G5 | `DELETE /api/v1/recurring-schedules/:scheduleId` | Ngừng và xóa cấu hình lịch lặp (giữ nguyên các bài `posts` đã sinh ra trước đó) | ✅ | ✅ | Kiểm tra `can_schedule_post` trên mọi Page đích. |
| **H** | **Thống kê Insights Time-series (`/api/v1/insights`)** | | | | |
| H1 | `GET /api/v1/post-targets/:targetId/insights` | Xem lịch sử time-series (`reactions`, `comments`, `shares`, `reach`, `raw_insights_payload`) của 1 bài đăng trên Page | ✅ | ✅ | Kiểm tra `can_view_insights = TRUE` trên `page_id` của target. |
| H2 | `POST /api/v1/post-targets/:targetId/insights/sync` | Đẩy job thu thập thống kê mới nhất cho bài đăng | ✅ | ✅ | Kiểm tra `can_view_insights = TRUE` trên `page_id` của target. |
| H3 | `GET /api/v1/pages/:pageId/insights/summary` | Tổng hợp thống kê theo khoảng thời gian của 1 Page | ✅ | ✅ | Kiểm tra `can_view_insights = TRUE` trên `page_id`. |
| **I** | **Webhook Facebook (`/api/v1/webhooks/facebook`)** | | | | |
| I1 | `GET /api/v1/webhooks/facebook` | Xác minh Webhook (`hub.mode`, `hub.verify_token`, `hub.challenge`) | Public (Meta) | - | Đối chiếu `hub.verify_token` với `FB_WEBHOOK_VERIFY_TOKEN` bằng `timingSafeEqual`. |
| I2 | `POST /api/v1/webhooks/facebook` | Nhận sự kiện từ Meta, kiểm tra `X-Hub-Signature-256` trên raw body, lưu DB & trả `200 OK` ngay | Public (Meta) | - | Kiểm tra độ dài buffer chữ ký trước khi gọi `crypto.timingSafeEqual`. |
| **J** | **Cảnh báo Vận hành & Nhật ký Kiểm toán (`/api/v1/alerts`, `/api/v1/audit-logs`)** | | | | |
| J1 | `GET /api/v1/alerts` | Danh sách cảnh báo (`REAUTH_REQUIRED`, `PAGE_PAUSED_368`, `RATE_LIMIT_BUC_80001`, v.v.) | ✅ (Tất cả) | ✅ (Theo Page được gán) | `sub_user` chỉ thấy cảnh báo của Page mình được gán. |
| J2 | `PATCH /api/v1/alerts/:alertId/resolve` | Đánh dấu đã xử lý cảnh báo | ✅ | ❌ | Chỉ `admin`. |
| J3 | `GET /api/v1/audit-logs` | Tra cứu nhật ký kiểm toán theo `user_id`, `page_id`, `action` | ✅ | ❌ | Chỉ `admin`. |

---

## 4. Schema Validate Chi tiết cho Từng Nhóm Endpoint

Hệ thống sử dụng thư viện **`zod`** (ghim phiên bản cố định ở Bước d) để validate đồng nhất `headers`, `params`, `query`, và `body`. Mọi trường không khai báo trong schema sẽ bị loại bỏ hoặc từ chối (`strict()`).

### 4.1. Dùng chung (Common Schemas)
- `UuidParamSchema`: `z.string().uuid()`
- `IdempotencyHeaderSchema`:
  ```ts
  z.object({
    'idempotency-key': z
      .string()
      .trim()
      .min(8, 'Idempotency-Key tối thiểu 8 ký tự')
      .max(128, 'Idempotency-Key tối đa 128 ký tự')
      .regex(/^[A-Za-z0-9_.:-]+$/, 'Idempotency-Key chỉ chứa chữ, số và ký tự _ . : -')
  })
  ```
- `PaginationQuerySchema`:
  ```ts
  z.object({
    limit: z.coerce.number().int().min(1).max(100).default(20),
    cursor: z.string().trim().max(512).optional()
  })
  ```
- `TimeWindowSchema` (khung giờ cho phép theo `Asia/Ho_Chi_Minh`):
  ```ts
  z.object({
    start: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Định dạng HH:mm (00:00 - 23:59)'),
    end: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Định dạng HH:mm (00:00 - 23:59)')
  }).refine((w) => w.start < w.end, 'Giờ bắt đầu (start) phải nhỏ hơn giờ kết thúc (end)')
  ```

---

### 4.2. Nhóm A & B: Xác thực & Quản lý Người dùng (`/api/v1/auth`, `/api/v1/users`)

1. **`POST /api/v1/auth/login`**
   - **Body:**
     - `email`: `z.string().trim().toLowerCase().email().max(255)`
     - `password`: `z.string().min(8).max(128)`
2. **`POST /api/v1/users` (Chỉ Admin)**
   - **Body:**
     - `email`: `z.string().trim().toLowerCase().email().max(255)`
     - `password`: `z.string().min(10).max(128)` (bắt buộc có chữ hoa, chữ thường, số)
     - `full_name`: `z.string().trim().min(2).max(255)`
     - `role`: `z.enum(['admin', 'sub_user']).default('sub_user')`
3. **`PATCH /api/v1/users/:userId` (Chỉ Admin)**
   - **Params:** `userId` (`UuidParamSchema`)
   - **Body (ít nhất 1 trường):**
     - `full_name`: `z.string().trim().min(2).max(255).optional()`
     - `password`: `z.string().min(10).max(128).optional()`
     - `is_active`: `z.boolean().optional()` (dùng để khóa/mở khóa người dùng phụ, không xóa cứng)
4. **`PUT /api/v1/users/:userId/page-permissions` (Chỉ Admin)**
   - **Params:** `userId` (`UuidParamSchema`)
   - **Body:**
     - `permissions`: mảng tối đa `200` phần tử, mỗi phần tử:
       - `page_id`: `z.string().uuid()`
       - `can_create_post`: `z.boolean().default(true)`
       - `can_schedule_post`: `z.boolean().default(true)`
       - `can_publish_now`: `z.boolean().default(true)`
       - `can_view_insights`: `z.boolean().default(true)`

---

### 4.3. Nhóm C & D: OAuth Facebook Login for Business, Pages & Page Groups

1. **`GET /api/v1/oauth/facebook/url` (Chỉ Admin)**
   - **Query:**
     - `login_mode`: `z.enum(['business', 'standard']).default('business')` (mặc định `'business'` dùng `FB_LOGIN_CONFIG_ID` từ `.env`).
   - **Response `data`:** `{ auth_url: string, state_expires_at: string, login_mode: 'business' }`.
2. **`GET /api/v1/oauth/facebook/callback`**
   - **Query:**
     - `code`: `z.string().trim().min(1).max(2048)`
     - `state`: `z.string().trim().min(32).max(256)`
3. **`PATCH /api/v1/pages/:pageId/config` (Chỉ Admin)**
   - **Params:** `pageId` (`UuidParamSchema`)
   - **Body (ít nhất 1 trường):**
     - `is_auto_post_enabled`: `z.boolean().optional()`
     - `max_posts_per_day`: `z.number().int().min(0).max(200).optional()`
     - `min_interval_seconds`: `z.number().int().min(0).max(86400).optional()`
     - `allowed_time_windows`: `z.array(TimeWindowSchema).min(1).max(6).optional()`
     - `template_variables`: `z.record(z.string().regex(/^[a-zA-Z0-9_]{1,32}$/), z.string().max(500)).optional()`
     - `configured_insight_metrics`: `z.array(z.string().trim().regex(/^[a-z0-9_]{2,64}$/)).max(25).optional()`
4. **`POST /api/v1/page-groups` & `PUT /api/v1/page-groups/:groupId` (Chỉ Admin)**
   - **Body:**
     - `name`: `z.string().trim().min(2).max(128)`
     - `description`: `z.string().trim().max(500).optional()`
     - `page_ids`: `z.array(z.string().uuid()).min(1).max(200)` (loại bỏ trùng lặp)

---

### 4.4. Nhóm E: Upload Media (`/api/v1/media`)

1. **`POST /api/v1/media/upload` (`multipart/form-data` qua `multer`)**
   - **File constraints:**
     - Ảnh (`image`): MIME chỉ chấp nhận `image/jpeg`, `image/png`, `image/webp`, `image/gif`; dung lượng tối đa mặc định `10 MB` (cấu hình qua `MAX_IMAGE_SIZE_BYTES`).
     - Video (`video`): MIME chỉ chấp nhận `video/mp4`, `video/quicktime` (`.mov`); dung lượng tối đa mặc định `200 MB` (cấu hình qua `MAX_VIDEO_SIZE_BYTES`).
     - Kiểm tra magic bytes đầu file khớp với MIME khai báo, lưu vào thư mục quản lý nội bộ với tên UUID, tính `sha256_checksum`.
2. **`POST /api/v1/media/from-url` (Hỗ trợ URL sau)**
   - **Body:**
     - `media_type`: `z.enum(['image', 'video'])`
     - `remote_url`: `z.string().url().max(2048).refine((u) => u.startsWith('https://'), 'Chỉ chấp nhận URL HTTPS')`
     - `mime_type`: `z.enum(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'video/mp4', 'video/quicktime'])`

---

### 4.5. Nhóm F & G: Bài đăng, Đặt lịch, Đăng hàng loạt & Lịch lặp lại

1. **`POST /api/v1/posts` (Tạo bản nháp hoặc tạo kèm Page đích)**
   - **Headers:** `IdempotencyHeaderSchema` (bắt buộc)
   - **Body:**
     - `title`: `z.string().trim().max(255).optional()`
     - `post_type`: `z.enum(['text', 'link', 'photo', 'multi_photo', 'video'])`
     - `base_message`: `z.string().trim().max(63206)`
     - `link_url`: `z.string().url().max(2048).optional()`
     - `media_asset_ids`: `z.array(z.string().uuid()).max(10).default([])`
     - `dedup_window_hours`: `z.number().int().min(0).max(720).default(24)`
     - `targets`: mảng tùy chọn (nếu chỉ lưu nháp chưa chọn Page thì có thể rỗng `[]`, nếu chọn sẵn Page thì `1..100` phần tử):
       - `page_id`: `z.string().uuid()`
       - `variant_message`: `z.string().trim().max(63206).optional()`
   - **Cross-field Refinements (Ràng buộc chéo):**
     - Nếu `post_type === 'text'`: `base_message.length >= 1`, `link_url` không có, `media_asset_ids.length === 0`.
     - Nếu `post_type === 'link'`: bắt buộc có `link_url` hợp lệ, `media_asset_ids.length === 0`.
     - Nếu `post_type === 'photo'`: `media_asset_ids.length === 1` (và asset phải có `media_type = 'image'`).
     - Nếu `post_type === 'multi_photo'`: `media_asset_ids.length` từ `2` đến `10` (tất cả đều là `image`).
     - Nếu `post_type === 'video'`: `media_asset_ids.length === 1` (và asset phải có `media_type = 'video'`).

2. **`POST /api/v1/posts/:postId/schedule` (Đặt lịch cho bài đăng)**
   - **Headers:** `IdempotencyHeaderSchema` (bắt buộc)
   - **Params:** `postId` (`UuidParamSchema`)
   - **Body:**
     - `schedule_mode`: `z.enum(['internal', 'fb_native']).default('internal')`
     - `scheduled_at`: chuỗi ISO 8601 có offset (ví dụ `"2026-11-15T09:30:00+07:00"`) hoặc UTC.
     - `timezone`: `z.literal('Asia/Ho_Chi_Minh').default('Asia/Ho_Chi_Minh')`
     - `stagger_delay_sec`: `z.number().int().min(0).max(3600).default(0)`
     - `jitter_max_sec`: `z.number().int().min(0).max(600).default(0)`
   - **Cross-field Refinements:**
     - Nếu `schedule_mode === 'internal'`: `scheduled_at` phải ở tương lai (`> NOW() + 30 seconds`).
     - Nếu `schedule_mode === 'fb_native'` (`scheduled_publish_time` của Facebook): `scheduled_at` cho từng Page đích **bắt buộc nằm trong khoảng `[NOW() + 10 minutes, NOW() + 30 days]`** theo đúng chính sách Graph API.

3. **`POST /api/v1/bulk-posts` (Đăng / Hẹn giờ hàng loạt lên nhiều Page hoặc Nhóm Page)**
   - **Headers:** `IdempotencyHeaderSchema` (bắt buộc)
   - **Body:**
     - Kế thừa toàn bộ trường nội dung của `POST /api/v1/posts` (`title`, `post_type`, `base_message`, `link_url`, `media_asset_ids`, `dedup_window_hours`).
     - `target_page_ids`: `z.array(z.string().uuid()).max(200).default([])`
     - `target_group_ids`: `z.array(z.string().uuid()).max(50).default([])`
       *(Refinement: phải có ít nhất 1 `target_page_ids` hoặc 1 `target_group_ids`)*.
     - `page_variants`: `z.record(z.string().uuid(), z.string().trim().min(1).max(63206)).default({})` (biến thể nội dung riêng theo `page_id`, kết hợp nội suy biến mẫu `{page_name}`, `{hotline}`, `{hashtag}`).
     - `schedule_mode`: `z.enum(['immediate', 'internal', 'fb_native']).default('internal')`
     - `scheduled_at`: `z.string().datetime({ offset: true }).optional()` (bắt buộc khi `schedule_mode !== 'immediate'`).
     - `stagger_delay_sec`: `z.number().int().min(0).max(3600).default(60)` (giãn cách giữa các Page).
     - `jitter_max_sec`: `z.number().int().min(0).max(600).default(30)` (ngẫu nhiên hóa thời điểm đăng).

4. **`POST /api/v1/recurring-schedules` (Lịch đăng lặp lại hằng ngày/tuần)**
   - **Headers:** `IdempotencyHeaderSchema` (bắt buộc)
   - **Body:**
     - `title`: `z.string().trim().min(2).max(255)`
     - `post_type`: `z.enum(['text', 'link', 'photo', 'multi_photo', 'video'])`
     - `base_message`: `z.string().trim().max(63206)`
     - `link_url`: `z.string().url().max(2048).optional()`
     - `media_asset_ids`: `z.array(z.string().uuid()).max(10).default([])`
     - `frequency`: `z.enum(['daily', 'weekly'])`
     - `days_of_week`: `z.array(z.number().int().min(1).max(7)).max(7).default([])`
       *(Refinement: bắt buộc có ít nhất 1 thứ trong tuần `1..7` khi `frequency === 'weekly'`)*.
     - `time_of_day`: `z.string().regex(/^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/, 'Định dạng HH:mm hoặc HH:mm:ss')`
     - `timezone`: `z.literal('Asia/Ho_Chi_Minh').default('Asia/Ho_Chi_Minh')`
     - `start_date`: `z.string().regex(/^\d{4}-\d{2}-\d{2}$/)`
     - `end_date`: `z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional()`
     - `stagger_delay_sec`: `z.number().int().min(0).max(3600).default(60)`
     - `jitter_max_sec`: `z.number().int().min(0).max(600).default(30)`
     - `target_page_ids`: `z.array(z.string().uuid()).max(200).default([])`
     - `target_group_ids`: `z.array(z.string().uuid()).max(50).default([])`
     - `page_variants`: `z.record(z.string().uuid(), z.string().trim().min(1).max(63206)).default({})`

---

### 4.6. Nhóm H, I & J: Insights, Webhook & Giám sát

1. **`GET /api/v1/post-targets/:targetId/insights` & `GET /api/v1/pages/:pageId/insights/summary`**
   - **Query:**
     - `from`: `z.string().datetime({ offset: true }).optional()`
     - `to`: `z.string().datetime({ offset: true }).optional()`
     - `include_dry_run`: `z.coerce.boolean().default(false)` (mặc định chỉ thống kê dữ liệu thật `is_dry_run = FALSE`).
     - Kế thừa `PaginationQuerySchema`.
2. **`GET /api/v1/webhooks/facebook` (Xác minh Webhook của Meta)**
   - **Query:**
     - `'hub.mode'`: `z.literal('subscribe')`
     - `'hub.verify_token'`: `z.string().min(1).max(256)`
     - `'hub.challenge'`: `z.string().min(1).max(256)`
3. **`POST /api/v1/webhooks/facebook` (Nhận sự kiện Webhook)**
   - **Headers:**
     - `'x-hub-signature-256'`: `z.string().regex(/^sha256=[a-fA-F0-9]{64}$/)` (xác thực HMAC-SHA256 trên `req.rawBody` và kiểm tra độ dài buffer trước khi gọi `crypto.timingSafeEqual`).
   - **Body:**
     - `object`: `z.literal('page')`
     - `entry`: `z.array(z.object({ id: z.string(), time: z.number().optional(), changes: z.array(z.any()).optional(), messaging: z.array(z.any()).optional() })).min(1)`
4. **`GET /api/v1/alerts` & `GET /api/v1/audit-logs`**
   - **Query (`/api/v1/alerts`):**
     - `resolved`: `z.coerce.boolean().optional()`
     - `severity`: `z.enum(['info', 'warning', 'critical']).optional()`
     - `page_id`: `z.string().uuid().optional()`
     - Kế thừa `PaginationQuerySchema`.
   - **Query (`/api/v1/audit-logs` - Chỉ Admin):**
     - `user_id`: `z.string().uuid().optional()`
     - `page_id`: `z.string().uuid().optional()`
     - `action`: `z.string().trim().max(128).optional()`
     - Kế thừa `PaginationQuerySchema`.
